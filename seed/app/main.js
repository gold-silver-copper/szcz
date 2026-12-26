import { repair, run } from './agent.js'
import { createMenu } from './commands.js'
import { compact, contextSize } from './compact.js'
import { startEffects } from './effects.js'
import { highlight, languageOf } from './highlight.js'
import { systemPrompt } from './prompt.js'
import { tools } from './tools.js'
import { createView, element } from './view.js'

const kernel = parent.szcz.connect(window)
const $ = id => document.getElementById(id)
const input = $('input')
const view = createView($('log'))

const IDEAS = [
  'Build an ASCII aquarium',
  'Make a tiny drum machine',
  'Code a neon snake game',
  'Spin a wireframe cube',
]

// --- chats: each has its own address, and the address without one is the home page

let chat
let running = null

async function openChat() {
  const id = kernel.route.get()
  if (chat && id === chat.id) return
  running?.abort()
  const found = (id && await kernel.kv.get('chat:' + id)) || newChat()
  if (id !== kernel.route.get()) return // another chat was opened meanwhile
  chat = found
  try { await draw() } catch (error) {
    chat = newChat()
    await draw()
    showError(new Error(`That chat cannot be shown: ${error.message}`))
  }
}

const newChat = () => ({ id: crypto.randomUUID(), title: '', transcript: [], queue: [], resume: false })

/** Adds what you said to the chat. */
async function record(text) {
  const entry = { role: 'user', text }
  chat.transcript.push(entry)
  follow(() => view.entry(entry))
  await save(chat)
}

/** The list of chats, without what a broken version of me may have put in it. */
const chats = async () => [await kernel.kv.get('chats')].flat().filter(one => typeof one?.id === 'string')

async function save(saved) {
  if (!saved.transcript.length) return // a new chat is saved with its first message, which names it
  saved.title ||= saved.transcript.find(({ text }) => !text.startsWith('[kernel]'))?.text.slice(0, 200) ?? ''
  await kernel.kv.set('chat:' + saved.id, saved)
  if (kernel.mode !== 'probe') others.postMessage(saved.id)
  const index = await chats()
  if (index[0]?.id !== saved.id) await kernel.kv.set('chats', [{ id: saved.id, title: saved.title, time: Date.now() }, ...index.filter(({ id }) => id !== saved.id)])
  if (saved === chat && kernel.route.get() !== saved.id) kernel.route.push(saved.id)
  if (saved === chat) showPlace()
}

// Other tabs may have the same chat open. An idle one follows along, and only one at a time may work on it.
const others = new BroadcastChannel('szcz')
const lockOf = one => `szcz:${kernel.mode}:${one.id}` // a test start opens the chat that is waiting for it
const busyElsewhere = async () => (await navigator.locks.query()).held.some(({ name }) => name === lockOf(chat))
others.onmessage = async ({ data: id }) => {
  if (id !== chat?.id || running) return
  const found = await kernel.kv.get('chat:' + id)
  if (!found || id !== chat.id || running) return
  chat = found
  await draw()
}

function showPlace() {
  const started = chat.transcript.length > 0
  document.body.classList.toggle('home', !started)
  $('intro').hidden = $('home').hidden = started
  kernel.route.title(started ? (running ? '● ' : '') + chat.title : '')
}

function follow(change) {
  const page = document.scrollingElement
  const atEnd = page.scrollHeight - page.scrollTop - page.clientHeight < 120
  change()
  if (atEnd) page.scrollTop = page.scrollHeight
}

async function draw() {
  view.clear()
  chat.transcript.forEach(view.entry)
  const index = await chats()
  $('chats').replaceChildren(...index.map(({ id, title, time }) => element('li', {},
    element('a', { href: kernel.route.href(id), target: '_top', textContent: title }),
    ...time ? [element('time', { textContent: new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) })] : [])))
  $('earlier').hidden = !index.length
  showPlace()
  showContext()
  document.scrollingElement.scrollTop = chat.transcript.length ? document.scrollingElement.scrollHeight : 0
}

function note(text, className = 'note') {
  follow(() => view.add(element('p', { role: className === 'error' ? 'alert' : 'status', className, textContent: text })))
}

function showError(error) {
  note(error.message, 'error')
  if (/usage_limit/.test(error.code)) $('log').lastChild.lastChild.append(' ', element('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener', textContent: 'Manage usage' }))
}

/** For the js tool: puts live content, unlike an answer, in the chat. */
function show(content) {
  const node = typeof content === 'string' ? document.createRange().createContextualFragment(content) : content
  follow(() => view.add(element('figure', {}, node)))
}

// --- what it is doing now. style.css moves differently for each state.

const DOING = { waiting: 'Waiting for the model', thinking: 'Thinking', writing: 'Writing', coding: 'Writing code', working: 'Running' }

function doing(state, detail = '') {
  document.body.dataset.state = state
  $('doing').textContent = `${DOING[state]} ${detail}`
}

/** Runs one thing at a time, showing that it does. `task` gets the chat it is for, which may not stay the open one. */
async function work(state, detail, task) {
  const controller = running = new AbortController()
  const [mine, began] = [chat, performance.now()]
  const recorded = Promise.all(chat.queue.splice(0).map(record)) // now, so that you see it even if the model cannot be reached
  const tick = () => { $('clock').textContent = `${Math.round((performance.now() - began) / 1000)}s${chat.queue.length ? ` · ${chat.queue.length} queued` : ''}` }
  const clock = setInterval(tick, 500)
  tick()
  doing(state, detail)
  try {
    await recorded
    const { selected, effort } = await kernel.llm.models()
    if (!selected) throw new Error('This account has no usable models.')
    const { signal } = controller
    await navigator.locks.request(lockOf(mine), { signal }, () => task(mine, { chat: mine, llm: kernel.llm, model: selected.id, effort, window: selected.context, signal }))
  } catch (error) {
    if (!controller.signal.aborted && chat === mine) showError(error)
  } finally {
    clearInterval(clock)
    if (running === controller) { running = null; delete document.body.dataset.state; showPlace() }
  }
}

function showContext() {
  const size = current?.context
  const tokens = contextSize(chat.transcript)
  $('context').hidden = !(tokens / size > .1) // nobody needs an empty meter
  if (!size) return
  $('context').value = tokens / size
  $('context').title = `${tokens.toLocaleString()} of ${size.toLocaleString()} tokens of memory used. Older messages are summarised when it runs out, or with /compact.`
}

// --- running

async function submit(text) {
  if (!text.trim()) return
  if (text.startsWith('/') && menu.run(text)) return
  if (!running && await busyElsewhere()) { input.value = text; return note('This chat is busy in another tab.') }
  if (text.startsWith('!')) return runMine(text.slice(1).trim())
  if (!kernel.llm.status().signedIn) { input.value = text; return kernel.signIn() }
  chat.queue.push(text)
  if (!running) await go()
}

/** "! code" runs JavaScript yourself. The model sees it with your next message. */
async function runMine(source) {
  const code = /^(return|const|let|for|if|throw)\b|;|\n/.test(source) ? source : `return (${source}\n)`
  const result = await tools.find(({ name }) => name === 'js').run({ code, where: 'page' }, { kernel, show }).catch(String)
  const text = `! ${source}\n${result}`
  if (running) chat.queue.push(text) // never between a step and its result
  else await record(text)
}

const go = () => work('waiting', '', async (mine, options) => {
  const here = work => (...args) => { if (chat === mine) work(...args) }
  await run({
    ...options, tools, system: systemPrompt(await kernel.fs.list()),
    context: { kernel, show },
    save: () => save(mine),
    on: {
      state: here(doing),
      thinking: here(delta => follow(() => view.thinking(delta))),
      writing: here(delta => view.writing(delta, follow)),
      running: here(view.running),
      redraw: here(draw),
      entry: here(entry => { follow(() => view.entry(entry)); showContext() }),
    },
  })
})

const compactNow = focus => running ? note('It does that by itself when needed. Wait until I am done, or press Escape.')
  : work('writing', 'a summary of the earlier messages', async (mine, options) => {
    mine.transcript = repair(mine.transcript)
    const done = await compact({ ...options, focus, asked: true })
    if (done) await save(mine)
    if (chat === mine) done ? await draw() : note('There is nothing to summarise yet.')
  })

// --- your own source

async function showFiles() {
  const paths = await kernel.fs.list()
  $('file').replaceChildren(...paths.map(path => new Option(path)))
  await showFile()
  $('files').showModal()
}
async function showFile() {
  $('source').replaceChildren(element('code', { textContent: await kernel.fs.read($('file').value) }))
  highlight($('source').firstChild, languageOf($('file').value))
}
$('file').onchange = showFile

// --- the message box

/** Chooses the option of `select` that has these words in it. */
const pick = select => words => {
  const options = [...select.options]
  const found = words && options.find(({ value, text }) => `${value} ${text}`.toLowerCase().includes(words.toLowerCase()))
  if (!found) return note(`Choose one of: ${options.map(({ text }) => text).join(', ') || 'nothing, for this model'}`)
  select.value = found.value
  select.onchange()
}
const menu = createMenu({
  input, list: $('menu'),
  commands: [
    { name: 'new', about: 'Start a new chat', run: () => open(kernel.route.href(''), '_top') },
    { name: 'model', about: 'Choose the model', takes: true, run: pick($('models')) },
    { name: 'effort', about: 'Choose how hard it thinks', takes: true, run: pick($('efforts')) },
    { name: 'compact', about: 'Summarise the older messages for the model', run: compactNow },
    { name: 'files', about: 'Look at my source code', run: showFiles },
    { name: 'versions', about: 'Go back to an earlier version of me', run: () => kernel.versions() },
    { name: 'account', about: 'Sign in or change account', run: () => kernel.signIn() },
    { name: 'help', about: 'Keys and commands', run: () => note('Enter sends, Shift+Enter makes a new line, Escape stops, ↑ brings back your last message. ! runs JavaScript in this page. Messages you send while I work are read at the next step.') },
  ],
})

// What you have not sent yet survives a reload and a new version.
const keepDraft = () => { if (kernel.mode !== 'probe') sessionStorage.setItem('szcz.draft', input.value) }
input.addEventListener('input', keepDraft)
input.addEventListener('keyup', keepDraft) // the / menu empties the box without an input event
if (kernel.mode !== 'probe') input.value = sessionStorage.getItem('szcz.draft') ?? ''

/** Stops, and gives back the messages that were still waiting. */
function stop() {
  if (!running) return
  running.abort()
  const mine = chat.queue.filter(text => !text.startsWith('! '))
  chat.queue = chat.queue.filter(text => text.startsWith('! '))
  input.value = [...mine, input.value].filter(Boolean).join('\n')
  keepDraft()
}

$('composer').onsubmit = event => {
  event.preventDefault()
  const text = input.value
  input.value = ''
  keepDraft()
  submit(text)
}
input.onkeydown = event => {
  if (event.isComposing || menu.key(event)) return
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('composer').requestSubmit() }
  if (event.key === 'ArrowUp' && !input.value) {
    input.value = chat.transcript.findLast(entry => entry.role === 'user')?.text ?? ''
    event.preventDefault()
  }
}
$('card').onclick = event => { if (event.target === $('card') || event.target === $('tools')) input.focus() }
$('stop').onclick = stop
addEventListener('keydown', event => { if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) stop() })

// --- account

let current = null // the chosen model

async function showModels() {
  $('models').hidden = $('efforts').hidden = true
  if (!kernel.llm.status().signedIn) return
  try {
    const { models, selected, effort } = await kernel.llm.models()
    current = selected
    if (!selected) return
    $('models').replaceChildren(...models.map(({ id, label }) => new Option(label, id, false, id === selected.id)))
    $('efforts').replaceChildren(...selected.efforts.map(level => new Option(level, level, false, level === effort)))
    $('models').hidden = false
    $('efforts').hidden = !selected.efforts.length
    showContext()
  } catch (error) { if (kernel.mode !== 'probe') showError(error) }
}
$('models').onchange = () => { kernel.llm.choose({ model: $('models').value }); showModels() }
$('efforts').onchange = () => kernel.llm.choose({ effort: $('efforts').value })

// --- start

$('ideas').append(...IDEAS.map(text => element('li', {}, element('button', { type: 'button', textContent: text, onclick: () => submit(text) }))))
addEventListener('hashchange', async () => { await openChat(); input.focus() })
await openChat()
addEventListener('account', showModels)
showModels()
const notice = kernel.takeNotice()
startEffects(chat.resume && !notice) // it celebrates a new version
kernel.ready()

if (kernel.mode !== 'probe') {
  if (notice) chat.queue.push(`[kernel] ${notice}`)
  if (chat.resume) go()
}
