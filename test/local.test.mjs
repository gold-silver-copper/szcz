import assert from 'node:assert/strict'
import { mkdtemp, readFile, stat } from 'node:fs/promises'
import { request as rawRequest } from 'node:http'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { afterEach, beforeEach, test } from 'node:test'
import { serve } from '../szcz.js'
import { playOpenAI } from './openai.mjs'

let openai, app, directory
const start = async () => { app = await serve({ port: 0, directory, request: openai.request }) }
const mine = { 'x-szcz': '1' }
const get = (path, init = {}) => fetch(app.origin + path, { headers: mine, redirect: 'manual', ...init })
const status = async () => (await get('/local/status')).json()
async function signIn(query = '') {
  const login = await get('/auth/login' + query)
  return fetch(openai.approve(new URL(login.headers.get('location')).searchParams), { redirect: 'manual' })
}
beforeEach(async () => { openai = playOpenAI(); directory = await mkdtemp(join(tmpdir(), 'szcz-')); await start() })
afterEach(() => app.close())

test('signing in, answering, and staying signed in after a restart', async () => {
  const back = await signIn()
  assert.equal(back.headers.get('location'), '/')
  assert.equal(openai.seen.authorize.get('redirect_uri'), `${app.origin}/auth/callback`)
  const first = await status()
  assert.deepEqual(first, { signedIn: true, id: 'oaiapp_test', email: 'fox@example.com', event: { kind: 'new' }, accounts: [{ id: 'oaiapp_test', email: 'fox@example.com' }] })
  assert.equal((await status()).event, null)
  assert.equal((await stat(join(directory, 'chatgpt.json'))).mode & 0o777, 0o600)

  const hostId = openai.seen.authorize.get('ext_agent_host_id')
  app.close()
  await start()
  assert.equal((await status()).signedIn, true)
  const answer = await get('/local/openai/responses', { method: 'POST', body: '{"model":"gpt-test"}' })
  assert.equal(answer.headers.get('content-type'), 'text/event-stream')
  assert.match(await answer.text(), /Hello from your plan/)

  await signIn('?account=oaiapp_test')
  assert.equal(openai.seen.authorize.get('client_id'), 'oaiapp_test')
  assert.equal(openai.seen.authorize.get('ext_agent_host_id'), hostId)
  assert.equal((await status()).event.kind, 'ok')
})

test('an expired token is renewed once for everyone waiting', async () => {
  await signIn()
  openai.seen.expired = true
  const answers = await Promise.all([1, 2, 3].map(() => get('/local/openai/models')))
  assert.deepEqual(answers.map(answer => answer.status), [200, 200, 200])
  assert.equal(openai.seen.tokens.filter(form => form.grant_type === 'refresh_token').length, 1)
  assert.match(await readFile(join(directory, 'chatgpt.json'), 'utf8'), /SECRET-REFRESH-2/)
})

test('a session that OpenAI ended signs out cleanly', async () => {
  await signIn()
  openai.seen.expired = openai.seen.dead = true
  const answer = await get('/local/openai/models')
  assert.equal((await answer.json()).error.code, 'signed_out')
  assert.equal((await status()).signedIn, false)
  assert.equal((await status()).accounts.length, 1)
})

test('declining and replaying a callback are explained', async () => {
  openai.seen.deny = true
  await signIn()
  assert.match((await status()).event.message, /declined/)
  await fetch(`${app.origin}/auth/callback?code=x&state=made-up`, { redirect: 'manual' })
  assert.match((await status()).event.message, /too old/)
  assert.equal((await status()).signedIn, false)
})

test('signing out revokes the session', async () => {
  await signIn()
  assert.deepEqual(await (await get('/local/signout', { method: 'POST' })).json(), { confirmed: true })
  assert.equal(openai.seen.revoked[0].token, 'SECRET-REFRESH-1')
  assert.doesNotMatch(await readFile(join(directory, 'chatgpt.json'), 'utf8'), /SECRET/)
})

test('other sites and other files are out of reach', async () => {
  await signIn()
  assert.equal((await fetch(`${app.origin}/local/openai/models`)).status, 403)
  assert.equal((await fetch(`${app.origin}/local/status`, { method: 'OPTIONS', headers: { origin: 'https://evil.example', 'access-control-request-headers': 'x-szcz' } })).headers.get('access-control-allow-origin'), null)
  const rebound = await new Promise(resolve => rawRequest(`${app.origin}/local/status`, { headers: { ...mine, host: 'evil.example' } }, resolve).end())
  assert.equal(rebound.statusCode, 421)
  for (const path of ['/package.json', '/.git/config', '/kernel/%2e%2e/package.json', '/kernel/..%2fpackage.json']) assert.equal((await get(path)).status, 404, path)
  assert.equal((await get('/kernel/main.js')).status, 200)
  assert.doesNotMatch(JSON.stringify(await status()), /SECRET/)
})

test('an OpenAI key is passed along, and nothing of the plan with it', async () => {
  await signIn()
  const init = { headers: { ...mine, authorization: 'Bearer sk-mine' } }
  assert.equal((await get('/local/openai-key/models', init)).status, 200)
  assert.equal(openai.seen.auth.at(-1), 'Bearer sk-mine')
  await get('/local/openai-key/models')
  assert.equal(openai.seen.auth.at(-1), 'Bearer none')
})
