#!/usr/bin/env node
// Runs szcz on this computer, so that it can use a ChatGPT plan. OpenAI sends
// open-source apps back to 127.0.0.1 only, and its plan replies carry no CORS
// header, so a hosted page can neither finish the sign-in nor read an answer.
// This serves the page, does the sign-in, and passes model requests along.
// The tokens stay in a file only you can read. The page never sees them.
import { spawn } from 'node:child_process'
import { realpathSync } from 'node:fs'
import { chmod, mkdir, readFile, rename, writeFile } from 'node:fs/promises'
import { createServer } from 'node:http'
import { homedir } from 'node:os'
import { extname, join } from 'node:path'
import { Readable } from 'node:stream'
import { pipeline } from 'node:stream/promises'
import { fileURLToPath } from 'node:url'
import * as siwc from './kernel/siwc.js'

const PORT = 4747 // fixed: the browser keeps chats and versions per address
const ROOT = fileURLToPath(new URL('.', import.meta.url))
const TYPES = { '.html': 'text/html; charset=utf-8', '.js': 'text/javascript; charset=utf-8', '.css': 'text/css; charset=utf-8', '.json': 'application/json' }
const RELAY = { 'GET /local/openai/models': '/models', 'POST /local/openai/responses': '/responses' }
// With the page's own key: OpenAI does not let pages read why it refused one.
const KEY_RELAY = { 'GET /local/openai-key/models': '/models', 'POST /local/openai-key/responses': '/responses' }
const REFRESH_EARLY = 5 * 60 * 1000
const ATTEMPT_MS = 15 * 60 * 1000

const configDirectory = () => join(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), 'szcz')

/** `request` and `authorize` stand in for OpenAI in the tests. */
export async function serve({ port = PORT, directory = configDirectory(), request = fetch, authorize } = {}) {
  const file = join(directory, 'chatgpt.json')
  const state = { hostId: `urn:uuid:${crypto.randomUUID()}`, registrations: [], session: null }
  try { Object.assign(state, JSON.parse(await readFile(file, 'utf8'))) } catch (error) { if (error.code !== 'ENOENT') throw new Error(`Cannot read ${file}: ${error.message}`) }

  let saving = Promise.resolve()
  const save = () => saving = saving.catch(() => {}).then(async () => {
    await mkdir(directory, { recursive: true, mode: 0o700 })
    await writeFile(file + '.new', JSON.stringify(state, null, 2), { mode: 0o600 })
    await chmod(file + '.new', 0o600)
    await rename(file + '.new', file)
  })
  await save() // the host id must exist before the first sign-in

  const attempts = new Map()
  let event = null // the outcome of the last sign-in, told to the page once
  let refreshing = null
  let origin

  function renew() {
    refreshing ??= (async () => {
      const before = state.session
      try {
        const next = await siwc.refresh(before, request)
        if (state.session === before) { state.session = next; await save() }
      } catch (error) {
        if (siwc.isDead(error) && state.session === before) { state.session = null; await save() }
        throw error
      } finally { refreshing = null }
    })()
    return refreshing
  }

  async function login(query) {
    const registration = state.registrations.find(known => known.clientId === query.get('account')) ?? null
    const attempt = await siwc.begin({ registration, hostId: state.hostId, redirectUri: `${origin}/auth/callback` })
    attempts.set(attempt.state, attempt)
    setTimeout(() => attempts.delete(attempt.state), ATTEMPT_MS).unref()
    return authorize ? authorize + new URL(attempt.url).search : attempt.url
  }

  async function callback(url) {
    const attempt = attempts.get(url.searchParams.get('state'))
    if (!attempt) throw new Error('That sign-in is too old. Try again.')
    attempts.delete(attempt.state)
    const { registration, planUse, session } = await siwc.finish(attempt, url.search, request)
    const isNew = !state.registrations.some(known => known.clientId === registration.clientId)
    state.registrations = [registration, ...state.registrations.filter(known => known.clientId !== registration.clientId)]
    if (!planUse) {
      await save()
      throw new Error('You are signed in, but did not allow szcz to use your ChatGPT plan. Try again and allow plan usage.')
    }
    const old = state.session
    state.session = session
    await save()
    if (old) siwc.revoke(old, request)
    return { kind: isNew ? 'new' : 'ok' }
  }

  async function relay(incoming, response, path, key) {
    if (!key && !state.session) return json(response, 401, { error: { message: 'You are signed out of ChatGPT. Sign in again.', code: 'signed_out' } })
    const body = incoming.method === 'POST' ? await readAll(incoming) : undefined
    const gone = new AbortController()
    response.on('close', () => gone.abort())
    const send = () => request(siwc.RESOURCE + path, {
      method: incoming.method, body, signal: gone.signal,
      headers: { authorization: key ?? `Bearer ${state.session.accessToken}`, ...body && { 'content-type': 'application/json' } },
    })
    if (!key && state.session.expiresAt - Date.now() < REFRESH_EARLY) await renew()
    let answer = await send()
    if (answer.status === 401 && !key && state.session) { await answer.body?.cancel(); await renew(); answer = await send() }
    response.writeHead(answer.status, { 'content-type': answer.headers.get('content-type') ?? 'application/json', 'cache-control': 'no-store' })
    if (answer.body) await pipeline(Readable.fromWeb(answer.body), response)
    else response.end()
  }

  async function handle(incoming, response) {
    // A page on another site must not reach any of this, not even by pointing its own name here.
    if (incoming.headers.host !== new URL(origin).host) return response.writeHead(421).end()
    const url = new URL(incoming.url, origin)
    const route = `${incoming.method} ${url.pathname}`
    if (route === 'GET /auth/login') return redirect(response, await login(url.searchParams))
    if (route === 'GET /auth/callback') {
      try { event = await callback(url) } catch (error) { event = { kind: 'error', message: error.message } }
      return redirect(response, '/')
    }
    if (url.pathname.startsWith('/local/')) {
      // Another site cannot send this header without a preflight, which is never granted.
      if (incoming.headers['x-szcz'] !== '1') return response.writeHead(403).end()
      if (route === 'GET /local/status') {
        const told = event
        event = null
        return json(response, 200, {
          signedIn: Boolean(state.session), id: state.session?.clientId, email: state.session?.email, event: told,
          accounts: state.registrations.map(({ clientId, email }) => ({ id: clientId, email })),
        })
      }
      if (route === 'POST /local/signout') {
        const old = state.session
        state.session = null
        await save()
        return json(response, 200, { confirmed: !old || await siwc.revoke(old, request) })
      }
      if (RELAY[route]) return relay(incoming, response, RELAY[route])
      if (KEY_RELAY[route]) return relay(incoming, response, KEY_RELAY[route], incoming.headers.authorization ?? 'Bearer none')
      return response.writeHead(404).end()
    }
    const path = url.pathname === '/' ? 'index.html' : decodeURIComponent(url.pathname.slice(1))
    if (incoming.method !== 'GET' || path.split('/').includes('..') || !/^(index\.html|sw\.js|(kernel|seed)\/[\w./-]+)$/.test(path)) return response.writeHead(404).end()
    const content = await readFile(join(ROOT, path)).catch(() => null)
    if (!content) return response.writeHead(404).end()
    response.writeHead(200, { 'content-type': TYPES[extname(path)] ?? 'application/octet-stream', 'cache-control': 'no-cache' }).end(content)
  }

  const server = createServer((incoming, response) => handle(incoming, response).catch(error => {
    if (response.headersSent) return response.destroy()
    json(response, 502, { error: { message: siwc.isDead(error) ? 'Your ChatGPT sign-in has ended. Sign in again.' : `OpenAI could not be reached: ${error.message}`, code: siwc.isDead(error) ? 'signed_out' : 'unreachable' } })
  }))
  await new Promise((resolve, reject) => server.once('error', reject).listen(port, '127.0.0.1', resolve))
  origin = `http://127.0.0.1:${server.address().port}`
  return { origin, close: () => { server.closeAllConnections(); server.close() } }
}

const json = (response, status, body) => response.writeHead(status, { 'content-type': 'application/json', 'cache-control': 'no-store' }).end(JSON.stringify(body))
const redirect = (response, location) => response.writeHead(302, { location, 'cache-control': 'no-store', 'referrer-policy': 'no-referrer' }).end()

async function readAll(stream) {
  const parts = []
  for await (const part of stream) parts.push(part)
  return Buffer.concat(parts)
}

function openBrowser(url) {
  const [command, ...args] = { darwin: ['open'], win32: ['cmd', '/c', 'start', ''] }[process.platform] ?? ['xdg-open']
  spawn(command, [...args, url], { stdio: 'ignore', detached: true }).on('error', () => {}).unref()
}

if (process.argv[1] && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  const url = `http://127.0.0.1:${PORT}/`
  try {
    await serve()
    console.log(`szcz is running at ${url}\nPress Ctrl+C to stop it.`)
  } catch (error) {
    if (error.code !== 'EADDRINUSE') throw error
    const running = await fetch(url + 'local/status', { headers: { 'x-szcz': '1' } }).then(response => response.ok, () => false)
    if (!running) { console.error(`Another program is using port ${PORT}. Stop it and try again.`); process.exit(1) }
    console.log(`szcz is already running at ${url}`)
  }
  if (!process.argv.includes('--no-open')) openBrowser(url)
}
