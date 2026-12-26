// The part the agent does not edit: it boots the agent's page, tests its
// changes before they go live, keeps versions, and holds the credentials.
import * as store from './store.js'
import { createAccounts } from './accounts.js'
import * as nest from './creatures.js'
import { playModel, rehearse, sleep } from './rehearsal.js'
import { creaturesPanel, focusAgent, signInPanel, toast, versionsPanel, welcome } from './panels.js'

const START_MS = 10000
const ANSWER_MS = 4000
const stage = document.getElementById('stage')
const statusLine = document.getElementById('status')
const frames = new Set()
/** Passes a change on to the agent's page, as an ordinary event. */
const tell = name => { for (const { el } of frames) el.contentWindow.dispatchEvent(new Event(name)) }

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
        const text = (await store.tree('work')).get(store.normalise(path))
        if (text === undefined) throw new Error(`No such file: ${path}`)
        return text
      },
      async write(path, text) {
        readOnly()
        if (typeof text !== 'string') throw new Error('Files hold text. Put binary data in a data: URL.')
        const name = store.normalise(path)
        await store.updateWork(tree => { tree.set(name, text) })
      },
      async remove(path) {
        readOnly()
        const name = store.normalise(path)
        if (!await store.updateWork(tree => tree.delete(name))) throw new Error(`No such file: ${path}`)
      },
      changed: async () => store.changes(await store.tree('live'), await store.tree('work')),
      async revert() { readOnly(); await store.replaceWork(await store.tree('live')) },
    },
    kv: {
      get: key => store.get('app:' + key),
      set: async (key, value) => { if (!probe) await store.set('app:' + key, value) },
      delete: async key => { if (!probe) await store.remove('app:' + key) },
    },
    llm: probe ? frame.play.llm : {
      status: accounts.status,
      models: accounts.models,
      choose: accounts.choose,
      request: accounts.request,
    },
    /** The part of the page address after #, which names the open chat. */
    route: {
      get: () => decodeURIComponent(location.hash.slice(1)),
      push(id) { if (!probe) history.pushState(null, '', '#' + encodeURIComponent(id)) },
      href: id => `${location.pathname}${location.search}#${encodeURIComponent(id)}`,
      title(text) { if (!probe) document.title = text ? `${text} - szcz` : 'szcz' },
    },
    versions: () => { readOnly(); return versionsPanel(panelActions) },
    signIn: () => { readOnly(); return signInPanel(accounts) },
    /** Starts the edited code out of sight. Returns null, or what went wrong. */
    async check() { readOnly(); return check() },
    /** Runs the code that `check` passed, as a new version. Replaces the calling page. */
    async commit(label) {
      readOnly()
      const work = await store.tree('work')
      if (!tested || store.changes(tested, work).length) throw new Error('The files changed since they were tested. Call check again.')
      await store.publish(String(label || 'Untitled change').slice(0, 120), work)
      await boot()
    },
  }
}

function openFrame(mode) {
  const el = document.createElement('iframe')
  el.title = mode === 'probe' ? 'Test start' : 'Agent'
  el.className = 'waiting'
  const frame = { el, mode, errors: [], play: mode === 'probe' ? playModel(accounts.status()) : null }
  frame.ready = new Promise(resolve => { frame.markReady = () => resolve(true) })
  frame.failed = new Promise(resolve => { frame.fail = resolve })
  el.src = `./vfs/${nest.databaseOf(nest.here)}/${mode === 'probe' ? 'work' : 'live'}/app/index.html`
  frames.add(frame)
  stage.append(el)
  return frame
}

/** Whether it got ready in time. One that reports an error gets only `grace` more. */
const starts = (frame, grace) => Promise.race([frame.ready, frame.failed.then(() => sleep(grace)), sleep(START_MS)])

function closeFrame(frame) {
  frames.delete(frame)
  frame.el.remove()
}

/** The bar takes the colours of the page below it. */
function tint({ el }) {
  const { body, documentElement } = el.contentDocument
  const styles = [body, documentElement].map(node => el.contentWindow.getComputedStyle(node))
  const page = styles.find(({ backgroundColor }) => !/^(transparent|rgba\(.*, 0\))$/.test(backgroundColor))
  const bar = document.querySelector('nav')
  bar.style.background = page?.backgroundColor ?? ''
  for (const name of ['--grey', '--text']) page ? bar.style.setProperty(name, styles[0].color) : bar.style.removeProperty(name)
}
matchMedia('(prefers-color-scheme: dark)').onchange = () => { for (const frame of frames) if (frame.mode === 'live') tint(frame) }

function show(frame) {
  for (const other of [...frames]) if (other !== frame) closeFrame(other)
  frame.el.className = ''
  tint(frame)
  statusLine.hidden = true
  // A frame cannot take the focus while it is hidden, so what the agent asked for at start was lost.
  if (!document.querySelector('dialog')) focusAgent()
}

// Stays behind if a test start freezes the page, which nothing on the page can survive.
const TESTING = 'szcz.testing'

async function check() {
  tested = null
  const work = await store.tree('work')
  if (!work.has('app/index.html')) return 'app/index.html is missing'
  try { localStorage.setItem(TESTING, '1') } catch {} // it may be full
  const frame = openFrame('probe')
  try {
    const started = await starts(frame, 300)
    if (started) await sleep(400)
    if (frame.errors.length) return frame.errors.join('\n')
    if (!started) return `The page did not call kernel.ready() within ${START_MS / 1000} seconds`
    const deaf = await rehearse(frame, ANSWER_MS)
    if (frame.errors.length || deaf) return ['In the rehearsal:', ...frame.errors, deaf].filter(Boolean).join('\n')
    tested = work
    return null
  } finally { closeFrame(frame); localStorage.removeItem(TESTING) }
}

let boots = 0

async function boot() {
  const mine = ++boots // the user may pick a version while broken ones are still being tried
  let reason = 'its files are gone'
  if (store.sound(await store.tree('live'))) {
    const frame = openFrame('live')
    const started = await starts(frame, 3000)
    if (mine !== boots) return closeFrame(frame)
    if (started) return show(frame)
    reason = frame.errors.join('\n') || `it did not start within ${START_MS / 1000} seconds`
    closeFrame(frame)
  }
  if (mine !== boots) return
  const step = await store.stepBack()
  if (!step) {
    say('The agent did not start. Open Versions to restore or reset it.')
    return versionsPanel(panelActions, reason)
  }
  notice = `The version "${step.from}" failed to start and was rolled back to "${step.to}". The reason: ${reason}\nThe failed code is still in the work tree; fix it or call kernel.fs.revert().`
  toast(`“${step.from}” failed to start. Went back to “${step.to}”.`)
  return boot()
}

function say(text) {
  statusLine.hidden = false
  statusLine.textContent = text
}

async function latestSeed() {
  const load = async path => {
    const response = await fetch(`./seed/${path}`)
    if (!response.ok) throw new Error(`Could not download ${path} (${response.status})`)
    return response
  }
  const paths = await (await load('manifest.json')).json()
  return new Map(await Promise.all(paths.map(async path => [path, await (await load(path)).text()])))
}

/** Puts something else live, on a fresh page: a broken version may have harmed this one. */
async function replace(change) {
  boots++
  await change()
  localStorage.removeItem(TESTING)
  location.reload()
}

const panelActions = {
  restore: id => replace(() => store.restore(id)),
  reset: () => replace(async () => store.plant('Reset to original', await latestSeed())),
  async install(label, tree) {
    await store.replaceWork(tree)
    const problem = await check()
    if (problem) {
      await store.replaceWork(await store.tree('live'))
      throw new Error(`It did not pass the test start: ${problem}`)
    }
    await replace(() => store.publish(label, tree))
  },
  /** The last way out: like a first visit. */
  erase: () => replace(async () => {
    for (const frame of [...frames]) closeFrame(frame)
    await store.erase(nest.creatures().map(({ id }) => id))
    for (const name of Object.keys(localStorage)) if (name.startsWith('szcz.')) localStorage.removeItem(name)
    history.replaceState(null, '', location.pathname)
  }),
}

const live = async () => { const tree = await store.tree('live'); if (!store.sound(tree)) throw new Error('This one is too broken to copy. Restore a version first.'); return tree }
const myName = () => nest.creatures().find(({ id }) => id === nest.here).name
const creatureActions = {
  rename(id, name) { nest.rename(id, name); showName() },
  /** A new one with the same body and none of the chats. */
  split: async () => nest.bear(await nest.lay(`${myName()} II`, await live(), await latestSeed())),
  link: async () => `${location.origin}${location.pathname}#egg=${await nest.lay(myName(), await live(), await latestSeed())}`,
  async remove(id) { await store.erase([id]); nest.forget(id) },
}
const showName = () => { document.getElementById('name').textContent = myName() }

/** Brings a new creature to life, if this page was opened for one. */
async function hatch() {
  const egg = nest.takeEgg()
  if (!egg) return false
  try {
    const { name, tree } = await nest.hatch(egg, await latestSeed(), store.normalise)
    nest.rename(nest.here, name)
    showName()
    if (!store.changes(await store.tree('live'), tree).length) return false
    say('It is hatching…')
    await panelActions.install('Hatched', tree)
    return true
  } catch (error) { toast(`It did not hatch, so this is a plain szcz. ${error.message}`); return false }
}

/** Site updates reach people who changed nothing; everyone else can reset to get them. */
async function followSite() {
  const [old, live, work] = await Promise.all(['seed', 'live', 'work'].map(store.tree))
  if (store.changes(old, live).length || store.changes(old, work).length) return
  const next = await latestSeed()
  if (store.changes(old, next).length) await store.plant('Site update', next)
}

async function controlPage() {
  if (!navigator.serviceWorker || !window.indexedDB) throw new Error('This browser window does not support service workers. Private windows often turn them off.')
  const registration = await navigator.serviceWorker.register('./sw.js', { updateViaCache: 'none' })
  await registration.update().catch(() => {}) // we may be offline
  // After an update of the site, the old worker would not know what this page asks for.
  const next = registration.installing ?? registration.waiting
  if (next) await Promise.race([new Promise(resolve => {
    const look = () => { if (/activated|redundant/.test(next.state)) resolve() }
    next.addEventListener('statechange', look)
    look()
  }), sleep(5000)])
  const { active } = await navigator.serviceWorker.ready
  if (navigator.serviceWorker.controller === active) return
  // First visit, an update, or a forced reload.
  const controlled = new Promise(resolve => navigator.serviceWorker.addEventListener('controllerchange', resolve, { once: true }))
  active.postMessage('claim')
  await Promise.race([controlled, sleep(5000)])
}

addEventListener('hashchange', () => tell('hashchange'))

function showAccount() {
  const { signedIn, provider, label } = accounts.status()
  document.getElementById('account').textContent = !signedIn ? 'Sign in' : provider === 'chatgpt' ? 'Using ChatGPT plan' : label
  document.getElementById('usage').hidden = provider !== 'chatgpt'
  tell('account')
}

async function start() {
  await controlPage()
  accounts = await createAccounts(showAccount)
  document.getElementById('account').onclick = () => signInPanel(accounts)
  document.getElementById('history').onclick = () => versionsPanel(panelActions)
  document.getElementById('creatures').onclick = () => creaturesPanel(creatureActions)
  showName()
  for (const id of ['account', 'history', 'creatures']) document.getElementById(id).disabled = false // a click before this would be lost
  await accounts.finishOpenRouter().catch(error => toast(error.message))
  showAccount()
  // The way back in when a version freezes the page or ruins the database: nothing is opened until you say so.
  if (new URLSearchParams(location.search).has('safe')) {
    history.replaceState(null, '', nest.address() + location.hash)
    say('The agent is not running. Restore a version, or reload to start the current one.')
    return versionsPanel(panelActions)
  }
  const egg = /^#egg=([\w-]+)$/.exec(location.hash)?.[1]
  if (egg) {
    history.replaceState(null, '', nest.address())
    if (confirm('Someone sent you a creature. Its code will run in your browser and can use the account you are signed in to. Only let it in if you trust who sent it. Hatch it?')) return nest.bear(egg)
  }
  if (!await store.tree('live')) await store.plant('Original', await latestSeed())
  if (localStorage.getItem(TESTING)) {
    localStorage.removeItem(TESTING)
    notice = 'The last test start never finished: the changed code froze the page, or the page was closed. It did not go live, and is still in the work tree. Look for an endless loop before you apply it again, or call kernel.fs.revert().'
    toast('The last change never finished its test, so it did not go live.')
  }
  if (await hatch()) return
  await boot()
  if (accounts.event?.kind === 'new') welcome()
  else if (accounts.event?.kind === 'error') signInPanel(accounts, accounts.event.message)
  followSite().catch(error => console.warn('No site update:', error))
}

start().catch(error => {
  console.error(error)
  say(error.message)
  if (accounts) versionsPanel(panelActions, error.message)
})
