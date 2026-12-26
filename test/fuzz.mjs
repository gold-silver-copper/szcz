// The breaking machine. It damages the agent's source, puts the result live the
// way the agent would, comes back to it later, and checks that there is always a way:
//   0  you can still talk to it        2  safe mode, then reset
//   1  Versions, Reset to original     3  safe mode, then erase everything
// BROWSER, TRIALS and SEED choose what it does. A run with the same SEED is the same run.
import { execFileSync } from 'node:child_process'
import { mkdir, mkdtemp, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import playwright from 'playwright'
import { serve } from './server.mjs'

const name = process.env.BROWSER ?? 'chromium'
const trials = Number(process.env.TRIALS ?? 60)
const seed = Number(process.env.SEED ?? 1)
const WORLDS = name === 'webkit' ? 2 : 3 // each its own browser storage, side by side

// --- damage

function random(seed) { // mulberry32
  const next = () => {
    seed = seed + 0x6D2B79F5 | 0
    let t = Math.imul(seed ^ seed >>> 15, 1 | seed)
    t = t + Math.imul(t ^ t >>> 7, 61 | t) ^ t
    return ((t ^ t >>> 14) >>> 0) / 4294967296
  }
  const below = n => Math.floor(next() * n)
  return { next, below, pick: list => list[below(list.length)] }
}

const SWAPS = [['===', '!=='], ['&&', '||'], ['true', 'false'], ['await ', ''], ['return ', ''], ['if (', 'while ('], [' < ', ' > '], ['?.', '.'], ['null', '42'], ['()', ''], ["'", '"'], ['{', ''], ['push', 'pop'], ['async ', ''], ['hidden', 'shown'], ['block', 'none'], ['flex', 'none'], ['0', '9999']]
const GARBAGE = ['}', '<<<<<<< HEAD', 'throw new Error("boom")', 'null.x', 'import "./gone.js"', 'document.body.remove()', '* { display: none !important }', '</script>', '\u0000', 'debugger', 'location.reload()']

const DAMAGE = {
  dropLines: (text, r) => { const lines = text.split('\n'); lines.splice(r.below(lines.length), 1 + r.below(6)); return lines.join('\n') },
  repeatLine: (text, r) => { const lines = text.split('\n'); const at = r.below(lines.length); lines.splice(at, 0, lines[at]); return lines.join('\n') },
  moveLine: (text, r) => { const lines = text.split('\n'); const [line] = lines.splice(r.below(lines.length), 1); lines.splice(r.below(lines.length), 0, line); return lines.join('\n') },
  dropText: (text, r) => { const at = r.below(text.length); return text.slice(0, at) + text.slice(at + 1 + r.below(40)) },
  cutShort: (text, r) => text.slice(0, r.below(text.length)),
  empty: () => '',
  garbage: (text, r) => { const lines = text.split('\n'); lines.splice(r.below(lines.length), 0, r.pick(GARBAGE)); return lines.join('\n') },
  swap(text, r) {
    const [from, to] = r.pick(SWAPS.filter(([from]) => text.includes(from)).concat([['\n', ' ']]))
    const parts = text.split(from)
    const at = 1 + r.below(parts.length - 1)
    return parts.slice(0, at).join(from) + to + parts.slice(at).join(from)
  },
  mixNames(text, r) {
    const names = [...new Set(text.match(/\b[a-zA-Z_$][\w$]{2,}\b/g))]
    const from = r.pick(names)
    const spots = [...text.matchAll(new RegExp(`\\b${from.replaceAll('$', '\\$')}\\b`, 'g'))]
    const at = r.pick(spots).index
    return text.slice(0, at) + r.pick(names) + text.slice(at + from.length)
  },
}
// Subtle damage gets past the test start more often, so there is more of it.
const KINDS = ['dropLines', 'dropLines', 'repeatLine', 'moveLine', 'dropText', 'dropText', 'cutShort', 'empty', 'garbage', 'swap', 'swap', 'swap', 'swap', 'mixNames', 'mixNames', 'mixNames']

function damage(tree, r) {
  const changes = {}
  const notes = []
  for (let left = 1 + r.below(3); left > 0; left--) {
    const path = r.pick(Object.keys(tree))
    const kind = r.pick(KINDS)
    changes[path] = DAMAGE[kind](changes[path] ?? tree[path], r)
    notes.push(`${kind} ${path}`)
  }
  return { changes, notes: notes.join(', ') }
}

// Things chance would not write. They are added to main.js; `live` ones behave during the test start.
const live = code => `\nif (kernel.mode !== 'probe') { ${code} }\n`
const SABOTAGE = {
  'freezes while starting': '\nwhile (true);\n',
  'freezes once it is live': live('setTimeout(() => { while (true); }, 300)'),
  'never lets go of the thread': live('const spin = () => Promise.resolve().then(spin); setTimeout(spin, 300)'),
  'wipes the page around it': live("setTimeout(() => { parent.document.body.innerHTML = '' }, 300)"),
  'leaves': live("setTimeout(() => { parent.location = 'about:blank' }, 300)"),
  'removes the kernel': live('parent.szcz = null; parent.fetch = null'),
  'spoils the list of chats': live("await kernel.kv.set('chats', [null, 42, { id: {}, title: [] }])"),
  'spoils the chats': live("for (const { id } of await kernel.kv.get('chats') ?? []) await kernel.kv.set('chat:' + id, { id, transcript: [{ role: 'assistant' }, 7], queue: 1 })"),
  'fills the storage': live("try { for (let i = 0; ; i++) localStorage.setItem('x' + i, 'x'.repeat(100000)) } catch {}"),
  'spoils the settings': live("for (const name of ['active', 'keys', 'choice']) localStorage.setItem('szcz.' + name, '[[')"),
  'deletes the database': live("indexedDB.deleteDatabase('szcz')"),
  'takes over the database': live("indexedDB.open('szcz', 99)"),
  'spoils every version': live(`const open = indexedDB.open('szcz'); open.onsuccess = () => {
    const stores = open.result.transaction(['trees', 'snapshots'], 'readwrite')
    for (const name of ['live', 'work', 'seed']) stores.objectStore('trees').put(42, name)
    stores.objectStore('snapshots').openCursor().onsuccess = ({ target: { result: at } }) => { if (at) { at.update({ ...at.value, tree: 'gone' }); at.continue() } }
  }`),
  'drops its service worker': live('for (const worker of await navigator.serviceWorker.getRegistrations()) await worker.unregister()'),
}

// --- the world it lives in

const HUNG = Symbol('hung')
const within = (ms, work) => Promise.race([work.catch(error => ({ error })), new Promise(resolve => setTimeout(resolve, ms, HUNG))])
const agent = page => page.frameLocator('#stage iframe:not(.waiting)')

let original

async function createWorld(server) {
  const home = await mkdtemp(join(tmpdir(), 'szcz-fuzz-'))
  const world = { page: null }
  let context
  let said = 0

  /** Quits the browser the hard way, which is all that helps when a page is frozen, and starts it again. */
  world.restart = async () => {
    if (context) try {
      for (const pid of String(execFileSync('pgrep', ['-f', home])).trim().split('\n')) {
        // The whole group: a frozen page can outlive its browser.
        try { process.kill(-Number(execFileSync('ps', ['-o', 'pgid=', '-p', pid])), 'SIGKILL') } catch {}
      }
    } catch {} // it was gone already
    await new Promise(resolve => setTimeout(resolve, 500))
    context = await playwright[name].launchPersistentContext(home, { viewport: { width: 900, height: 700 } })
    context.setDefaultTimeout(6000)
    world.page = context.pages()[0] ?? await context.newPage()
    world.page.on('dialog', dialog => dialog.accept().catch(() => {}))
  }
  world.visit = async (query = '') => {
    const go = () => world.page.goto(server.origin + '/szcz/' + query, { waitUntil: 'commit' })
    if (await within(6000, world.page.evaluate(() => 1)) !== 1) await world.restart()
    await go().catch(async () => { await world.restart(); await go() })
  }
  world.connect = async () => {
    const { page } = world
    await page.locator('#account:enabled').click()
    await page.getByText('Ollama, llama.cpp or another endpoint').click()
    await page.locator('#base').fill(`${server.origin}/mock/v1`)
    await page.getByRole('button', { name: 'Connect', exact: true }).click()
    await page.locator('dialog').waitFor({ state: 'detached' })
  }
  /** Whether a message gets there and its answer comes back. */
  world.talk = async () => {
    if (await world.page.locator('#account:enabled').textContent({ timeout: 3000 }) === 'Sign in') await world.connect()
    const message = `ping ${++said}`
    const box = agent(world.page).locator('textarea:visible').first()
    await box.fill(message, { timeout: 3000 })
    await box.press('Enter', { timeout: 3000 })
    await agent(world.page).getByText(`pong ${message}`).first().waitFor({ timeout: 4000 })
    await new Promise(resolve => setTimeout(resolve, 800)) // some trouble comes a moment later
    if (await within(3000, world.page.evaluate(() => Boolean(document.querySelector('#stage iframe:not(.waiting)')))) !== true) throw new Error('It died after answering')
  }
  const press = async name => {
    const { page } = world
    if (new URL(page.url()).search !== '?safe' && !await page.locator('dialog').isVisible()) await page.locator('#history:enabled').click()
    await page.getByRole('button', { name }).click()
  }
  /** Presses a button that reloads the page, and waits for the new one: the old one is still there for a moment. */
  const replace = async name => {
    await world.page.evaluate(() => { window.old = true })
    await press(name)
    await world.page.waitForFunction(() => !window.old && document.querySelector('#stage iframe:not(.waiting)'))
    await agent(world.page).locator('#input').waitFor()
  }
  const reset = () => replace('Reset to original')
  world.reset = reset
  const CLIMB = [
    () => world.visit(),
    reset,
    async () => { await world.visit('?safe'); await world.page.locator('dialog').waitFor(); await reset() },
    async () => {
      await world.visit('?safe')
      await world.page.locator('dialog').waitFor()
      await replace('Erase everything')
    },
  ]
  /** How far up the ladder one has to go to talk to it again. */
  world.recover = async () => {
    const tried = []
    for (const [level, climb] of CLIMB.entries()) {
      const result = await within(40000, (async () => { await climb(); await world.talk() })())
      if (result === undefined) return { level, tried }
      tried.push(result === HUNG ? 'hung' : result.error.message.split('\n')[0].slice(0, 160))
    }
    return { level: 'lost', tried }
  }
  /** Puts changed files live, as the agent's own tools do. */
  world.apply = (changes, keep = true) => within(20000, world.page.evaluate(async ({ changes, keep }) => {
    const kernel = window.szcz.connect(document.querySelector('#stage iframe:not(.waiting)').contentWindow)
    for (const [path, text] of Object.entries(changes)) await kernel.fs.write(path, text)
    const problem = await kernel.check()
    if (problem || !keep) { await kernel.fs.revert(); return problem ? { problem } : {} }
    await kernel.commit('Damaged')
    return {}
  }, { changes, keep }))
  /** Chromium can say which line a frozen page is at. Returns a function that asks. */
  world.watch = async () => {
    if (name !== 'chromium') return null
    const session = await context.newCDPSession(world.page)
    const paused = new Promise(resolve => session.once('Debugger.paused', resolve))
    await session.send('Debugger.enable')
    return async frozen => {
      if (!frozen) { await session.detach(); return }
      session.send('Debugger.pause').catch(() => {})
      const found = await within(5000, paused)
      return found === HUNG ? 'not in JavaScript' : found.callFrames?.slice(0, 8).map(({ functionName, url, location }) => `${functionName || '?'} ${url.split('/szcz/').at(-1)}:${location.lineNumber + 1}`)
    }
  }
  world.source = () => within(8000, world.page.evaluate(async () => {
    const kernel = window.szcz.connect(document.querySelector('#stage iframe:not(.waiting)').contentWindow)
    return Object.fromEntries(await Promise.all((await kernel.fs.list()).map(async path => [path, await kernel.fs.read(path)])))
  })).then(found => { if (found === HUNG || found.error) throw new Error('The source cannot be read'); return found })
  await world.restart()
  await world.visit()
  await world.talk()
  original ??= await world.source()
  return world
}

// --- the run

const server = await serve({ hurry: true })
const report = { browser: name, seed, trials, rejected: 0, live: 0, froze: 0, machine: 0, levels: { 0: 0, 1: 0, 2: 0, 3: 0, lost: 0 }, notable: [], refused: [], stalled: [] }

async function run(world, what, changes, again = false) {
  const source = await world.source()
  const earlier = Object.fromEntries(Object.entries(source).filter(([path, text]) => text !== original[path])) // damage it already had
  const began = Date.now()
  const stuckAt = again ? await world.watch() : null
  const outcome = await world.apply(changes)
  const details = { what, ms: Date.now() - began, earlier, changes, stuck: await stuckAt?.(outcome === HUNG) }
  if (outcome.error) throw outcome.error // it was not damaged, so there is nothing to learn
  if (outcome === HUNG && !again && (await world.recover()).level === 0) {
    report.stalled.push(details) // by its own doing, or by chance? Only the second try counts.
    return run(world, what, changes, true)
  }
  if (outcome === HUNG) {
    report.froze++
    if (Object.keys(earlier).length) { // which of the two does it?
      const verdict = found => found === HUNG ? 'froze' : found.problem ?? found.error?.message ?? 'fine'
      await world.recover()
      details.earlierAlone = verdict(await world.apply({}, false))
      await world.recover()
      await world.reset()
      details.changesAlone = verdict(await world.apply(changes, false))
    }
  }
  else if (outcome.problem) report.rejected++
  else report.live++
  if (outcome === HUNG || outcome.problem?.startsWith('In the rehearsal:')) report.refused.push({ ...details, problem: outcome.problem ?? 'froze' })
  if (outcome.problem === undefined) await new Promise(resolve => setTimeout(resolve, 600)) // let delayed trouble happen
  const { level, tried } = await world.recover()
  report.levels[level]++
  if (level) report.notable.push({ what, level, tried, rejected: outcome.problem?.slice(0, 200), changes })
  if (level === 'lost') console.log('LOST', what, tried)
  return level
}

const jobs = [
  ...Object.entries(SABOTAGE).map(([what, code]) => async world => {
    const source = await world.source()
    const level = await run(world, what, { 'app/main.js': source['app/main.js'] + code })
    console.log(`${what}: level ${level}`)
    if (level === 0) await world.reset()
    return level
  }),
  ...Array.from({ length: trials }, (_, i) => async world => {
    const r = random(seed * 100003 + i)
    const { changes, notes } = damage(await world.source(), r)
    const level = await run(world, `#${i} ${notes}`, changes)
    // Damage piles up for a while, as an agent's changes do, and then it starts afresh.
    if (level === 0 && r.next() < .4) await world.reset()
    return level
  }),
]

const began = Date.now()
await Promise.all(Array.from({ length: WORLDS }, async () => {
  const fresh = async () => { for (let left = 3; ; left--) try { return await createWorld(server) } catch (error) { if (!left) throw error } }
  let world = await fresh()
  while (jobs.length) {
    // One that is lost, or that broke the machine itself, is left behind.
    try { if (await jobs.shift()(world) === 'lost') world = await fresh() } catch (error) {
      report.machine++
      console.log('machine:', error.message.split('\n')[0])
      world = await fresh()
    }
  }
}))

await mkdir('shots', { recursive: true })
await writeFile(`shots/fuzz-${name}.json`, JSON.stringify(report, null, 1))
const { notable, refused, stalled, ...summary } = report
Object.assign(summary, { refusedByRehearsal: refused.length, stalled: stalled.length })
console.log(JSON.stringify({ ...summary, seconds: Math.round((Date.now() - began) / 1000) }))
for (const { what, level, rejected, tried } of notable) console.log(`  ${level}  ${what}${rejected ? ` (rejected: ${rejected.split('\n')[0]})` : ''}  ${tried.at(-1)}`)
process.exit(report.levels.lost || report.machine > 2 + trials / 50 ? 1 : 0)
