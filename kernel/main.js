// The part the agent does not edit: it boots the agent's page, tests its
// changes before they go live, keeps versions, and holds the credentials.
import * as store from './store.js'
import { createAccounts } from './accounts.js'
import { signInPanel, toast, versionsPanel, welcome } from './panels.js'

const PROBE_MS = 8000
const LIVE_MS = 10000
const stage = document.getElementById('stage')
const statusLine = document.getElementById('status')
const frames = new Set()
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))

let accounts
let tested = null
let notice = null

const frameOf = win => [...frames].find(frame => frame.el.contentWindow === win)

window.szcz = {
  connect(win) {
    const frame = frameOf(win)
    if (!frame) throw new Error('Not a frame of this page')
    return api(frame)
  },
  report(win, message) {
    const frame = frameOf(win)
    if (!frame) return
    frame.errors.push(message)
    frame.fail()
  },
}

function api(frame) {
  const probe = frame.mode === 'probe'
  const readOnly = () => { if (probe) throw new Error('This is a test start; nothing may be changed from it') }
  return {
    mode: frame.mode,
    /** Call once the interface is up. A version that never does is rejected. */
    ready: () => frame.markReady(),
    /** What the kernel has to tell the agent, once. */
    takeNotice() { if (probe) return null; const text = notice; notice = null; return text },
    fs: {
      list: async () => [...(await store.tree('work')).keys()].sort(),
      async read(path) {
        const content = (await store.tree('work')).get(store.normalise(path))
        if (content === undefined) throw new Error(`No such file: ${path}`)
        return content
      },
      async write(path, content) {
        readOnly()
        const name = store.normalise(path)
        const isBlob = Object.prototype.toString.call(content) === '[object Blob]'
        await store.update('work', tree => { tree.set(name, isBlob ? content : String(content)) })
      },
      async remove(path) {
        readOnly()
        const name = store.normalise(path)
        if (!await store.update('work', tree => tree.delete(name))) throw new Error(`No such file: ${path}`)
      },
      changed: async () => store.changes(await store.tree('live'), await store.tree('work')),
      async revert() { readOnly(); await store.replaceWork(await store.tree('live')) },
    },
    kv: {
      get: key => store.get('app:' + key),
      set: async (key, value) => { if (!probe) await store.set('app:' + key, value) },
      delete: async key => { if (!probe) await store.remove('app:' + key) },
    },
    llm: {
      status: accounts.status,
      models: accounts.models,
      selectModel: id => { readOnly(); accounts.selectModel(id) },
      request: async (body, signal) => { readOnly(); return accounts.request(body, signal) },
      onChange: listener => frame.listeners.add(listener),
    },
    /** The part of the page address after #, which names the open chat. */
    route: {
      get: () => decodeURIComponent(location.hash.slice(1)),
      push(id) { if (!probe) history.pushState(null, '', '#' + encodeURIComponent(id)) },
      href: id => `${location.pathname}${location.search}#${encodeURIComponent(id)}`,
      title(text) { if (!probe) document.title = text ? `${text} - szcz` : 'szcz' },
      onChange: listener => frame.routes.add(listener),
    },
    signIn: () => { readOnly(); return signInPanel(accounts) },
    /** Starts the edited code out of sight. Returns null, or what went wrong. */
    async check() { readOnly(); return check() },
    /** Runs the code that `check` passed, as a new version. Replaces the calling page. */
    async commit(label) {
      readOnly()
      const work = await store.tree('work')
      if (!tested || !store.same(tested, work)) throw new Error('The files changed since they were tested. Call check again.')
      await store.publish(String(label || 'Untitled change').slice(0, 120), work)
      leaveSafeMode()
      await bootLive()
    },
  }
}

function openFrame(mode) {
  const el = document.createElement('iframe')
  el.title = mode === 'probe' ? 'Test start' : 'Agent'
  el.className = 'waiting'
  const frame = { el, mode, errors: [], listeners: new Set(), routes: new Set() }
  frame.ready = new Promise(resolve => { frame.markReady = resolve })
  frame.failed = new Promise(resolve => { frame.fail = resolve })
  el.src = mode === 'safe' ? './seed/app/index.html' : `./vfs/${mode === 'probe' ? 'work' : 'live'}/app/index.html`
  frames.add(frame)
  stage.append(el)
  return frame
}

function closeFrame(frame) {
  frames.delete(frame)
  frame.el.remove()
}

async function show(frame) {
  const swap = () => {
    for (const other of [...frames]) if (other !== frame) closeFrame(other)
    frame.el.className = ''
    statusLine.hidden = true
  }
  // One version melts into the next, where the browser can do that.
  if (frames.size > 1 && document.startViewTransition) {
    const melt = document.startViewTransition(swap)
    melt.ready.catch(() => {}) // skipped, for example in a background tab
    await melt.updateCallbackDone
  } else swap()
  // A frame cannot take the focus while it is hidden, so what the agent asked for at start was lost.
  if (!document.querySelector('dialog')) frame.el.contentDocument.querySelector('textarea, input:not([type=hidden]), [contenteditable]')?.focus({ preventScroll: true })
}

const seconds = ms => `${ms / 1000} seconds`

async function check() {
  tested = null
  const work = await store.tree('work')
  if (!work.has('app/index.html')) return 'app/index.html is missing'
  const frame = openFrame('probe')
  try {
    const started = await Promise.race([frame.ready.then(() => true), frame.failed.then(() => sleep(300)), sleep(PROBE_MS)])
    if (started) await sleep(400)
    if (frame.errors.length) return frame.errors.join('\n')
    if (!started) return `The page did not call kernel.ready() within ${seconds(PROBE_MS)}`
    const inputs = [...frame.el.contentDocument.querySelectorAll('textarea, input, [contenteditable]')]
    const usable = inputs.some(input => { const box = input.getBoundingClientRect(); return !input.disabled && box.width > 20 && box.height > 5 })
    if (!usable) return 'There is no visible text box left, so nobody could talk to you any more'
    tested = work
    return null
  } finally { closeFrame(frame) }
}

async function bootLive() {
  const frame = openFrame('live')
  const started = await Promise.race([frame.ready.then(() => true), sleep(LIVE_MS)])
  if (started) return show(frame)
  const reason = frame.errors.join('\n') || `it did not start within ${seconds(LIVE_MS)}`
  closeFrame(frame)
  const step = await store.stepBack()
  if (!step) {
    statusLine.hidden = false
    statusLine.textContent = 'The agent did not start. Open Versions to restore or reset it.'
    return versionsPanel(panelActions, reason)
  }
  notice = `The version "${step.from}" failed to start and was rolled back to "${step.to}". The reason: ${reason}\nThe failed code is still in the work tree; fix it or call kernel.fs.revert().`
  toast(`“${step.from}” failed to start. Went back to “${step.to}”.`)
  return bootLive()
}

async function bootSafe() {
  document.getElementById('mode').textContent = 'Safe mode: running the original'
  const frame = openFrame('safe')
  await frame.ready
  await show(frame)
}

function leaveSafeMode() {
  document.getElementById('mode').textContent = ''
  history.replaceState(null, '', location.pathname + location.hash)
}

async function latestSeed() {
  const load = async path => {
    const response = await fetch(`./seed/${path}?${Date.now()}`, { cache: 'no-cache' }) // the CDN may hold an old copy
    if (!response.ok) throw new Error(`Could not download ${path} (${response.status})`)
    return response
  }
  const paths = await (await load('manifest.json')).json()
  return new Map(await Promise.all(paths.map(async path => [path, await (await load(path)).text()])))
}

const panelActions = {
  latestSeed,
  boot() { leaveSafeMode(); return bootLive() },
  async install(label, tree) {
    await store.replaceWork(tree)
    const problem = await check()
    if (problem) {
      await store.replaceWork(await store.tree('live'))
      throw new Error(`It did not pass the test start: ${problem}`)
    }
    await store.publish(label, tree)
    await this.boot()
  },
}

/** Site updates reach people who changed nothing; everyone else can reset to get them. */
async function followSite() {
  const [old, live, work] = await Promise.all(['seed', 'live', 'work'].map(store.tree))
  if (!store.same(old, live) || !store.same(old, work)) return
  const next = await latestSeed()
  if (!store.same(old, next)) await store.plant('Site update', next)
}

async function controlPage() {
  if (!navigator.serviceWorker || !window.indexedDB) throw new Error('This browser window does not support service workers. Private windows often turn them off.')
  await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
  const { active } = await navigator.serviceWorker.ready
  if (navigator.serviceWorker.controller) return
  // First visit, or a forced reload.
  const controlled = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
  active.postMessage({ type: 'claim' })
  await Promise.race([controlled, sleep(5000)])
}

addEventListener('hashchange', () => { for (const frame of frames) for (const listener of frame.routes) listener() })

function showAccount() {
  const status = accounts.status()
  document.getElementById('account').textContent = status.signedIn ? status.label : 'Sign in'
  document.getElementById('usage').hidden = status.provider !== 'chatgpt'
  for (const frame of frames) for (const listener of frame.listeners) try { listener() } catch (error) { console.error(error) }
}

async function start() {
  await controlPage()
  accounts = await createAccounts(showAccount)
  document.getElementById('account').onclick = () => signInPanel(accounts)
  document.getElementById('history').onclick = () => versionsPanel(panelActions)
  for (const id of ['account', 'history']) document.getElementById(id).disabled = false // a click before this would be lost
  await accounts.finishOpenRouter().catch(error => toast(error.message))
  showAccount()
  if (!await store.tree('live')) await store.plant('Original', await latestSeed())
  if (new URLSearchParams(location.search).has('safe')) await bootSafe()
  else await bootLive()
  if (accounts.event?.kind === 'new') welcome()
  else if (accounts.event?.kind === 'error') signInPanel(accounts, accounts.event.message)
  followSite().catch(error => console.warn('No site update:', error))
}

start().catch(error => { statusLine.hidden = false; statusLine.textContent = error.message; console.error(error) })
