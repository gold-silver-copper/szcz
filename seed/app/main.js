import { repair, run } from './agent.js'
import { createMenu } from './commands.js'
import { compact, contextSize } from './compact.js'
import { highlight, languageOf } from './highlight.js'
import { systemPrompt } from './prompt.js'
import { tools } from './tools.js'
import { createView, element, seconds } from './view.js'

const kernel = parent.szcz.connect(window)
const $ = id => document.getElementById(id)
const input = $('input')
const view = createView($('log'))

const IDEAS = [
  'Turn yourself into a 1980s amber terminal',
  'Add a synth I can play with my keyboard',
  'Add a microphone button so I can talk to you',
  'Explain how you work, from your own source',
]

// --- chats: each has its own address, and the address without one is the home page

let chat
let running = null

async function openChat() {
  const id = kernel.route.get()
  if (chat && id === chat.id) return
  running?.abort()
  chat = (id && await kernel.kv.get('chat:' + id)) || newChat()
  await draw()
}

const newChat = () => ({ id: crypto.randomUUID(), title: '', transcript: [], queue: [], resume: false })

async function save(saved) {
  if (!saved.transcript.length) return // a new chat is saved with its first message, which names it
  saved.title ||= saved.transcript.find(entry => entry.role === 'user')?.text.slice(0, 60)
  await kernel.kv.set('chat:' + saved.id, saved)
  const index = await kernel.kv.get('chats') ?? []
  if (index[0]?.id !== saved.id) await kernel.kv.set('chats', [{ id: saved.id, title: saved.title, time: Date.now() }, ...index.filter(({ id }) => id !== saved.id)])
  if (saved === chat && kernel.route.get() !== saved.id) kernel.route.push(saved.id)
  if (saved === chat) showPlace()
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
  const index = await kernel.kv.get('chats') ?? []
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
let since = 0
let sent = false // before that, what is in the queue is what was just asked
let clock

function doing(state, detail = '') {
  document.body.dataset.state = state ?? ''
  $('status').hidden = $('stop').hidden = !state
  $('send').hidden = Boolean(state) && !input.value.trim()
  if (!state) return clearInterval(clock)
  $('doing').textContent = [DOING[state], detail].filter(Boolean).join(' ')
}

function startClock() {
  since = performance.now()
  sent = false
  const tick = () => { $('clock').textContent = [seconds(performance.now() - since).replace(/\.\d/, ''), sent && chat.queue.length && `${chat.queue.length} queued`].filter(Boolean).join(' · ') }
  clearInterval(clock)
  tick()
  clock = setInterval(tick, 500)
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
  if (text.startsWith('!')) return runMine(text.slice(1).trim())
  if (!kernel.llm.status().signedIn) { input.value = text; return kernel.signIn() }
  chat.queue.push(text)
  if (!running) await go()
}

/** "! code" runs JavaScript yourself. The model sees it with your next message. */
async function runMine(source) {
  const body = /^(return|const|let|for|if|throw)\b|;|\n/.test(source) ? source : `return (${source})`
  const text = await tools.find(({ name }) => name === 'js').run({ code: body, where: 'page' }, { kernel, show }).catch(String)
  const entry = { role: 'user', text: `! ${source}\n${text}` }
  chat.transcript.push(entry)
  follow(() => view.entry(entry))
  await save(chat)
}

async function go() {
  const controller = running = new AbortController()
  const mine = chat
  const here = work => (...args) => { if (chat === mine) work(...args) }
  startClock()
  doing('waiting')
  try {
    const { models, selected, effort } = await kernel.llm.models()
    if (!selected) throw new Error('This account has no usable models.')
    await run({
      chat: mine, llm: kernel.llm, model: selected, effort, window: models.find(({ id }) => id === selected)?.context, tools, signal: controller.signal,
      system: systemPrompt(await kernel.fs.list()),
      context: { kernel, show },
      save: () => save(mine),
      on: {
        state: here((...what) => { sent = true; doing(...what) }),
        thinking: here(delta => follow(() => view.thinking(delta))),
        writing: here(delta => view.writing(delta, follow)),
        running: here(view.running),
        redraw: here(draw),
        entry: here(entry => { follow(() => view.entry(entry)); showContext() }),
      },
    })
  } catch (error) {
    if (!controller.signal.aborted) here(showError)(error)
  } finally {
    if (running === controller) { running = null; doing(null); showPlace() }
  }
}

async function compactNow(focus) {
  if (running) return note('It does that by itself when needed. Wait until I am done, or press Escape.')
  const controller = running = new AbortController()
  const mine = chat
  startClock()
  doing('writing', 'a summary of the earlier messages')
  try {
    const { models, selected } = await kernel.llm.models()
    mine.transcript = repair(mine.transcript)
    const done = await compact({ chat: mine, llm: kernel.llm, model: selected, window: models.find(({ id }) => id === selected)?.context, focus, asked: true, signal: controller.signal })
    if (done) await save(mine)
    if (chat === mine && done) await draw()
    if (chat === mine && !done) note('There is nothing to summarise yet.')
  } catch (error) { if (!controller.signal.aborted && chat === mine) showError(error) } finally { running = null; doing(null); showPlace() }
}

// --- your own source

async function showFiles() {
  const paths = await kernel.fs.list()
  $('file').replaceChildren(...paths.map(path => new Option(path)))
  await showFile()
  $('files').showModal()
}
async function showFile() {
  const text = await kernel.fs.read($('file').value)
  $('source').replaceChildren(element('code', { textContent: typeof text === 'string' ? text : `${text.size} bytes` }))
  highlight($('source').firstChild, languageOf($('file').value))
}
$('file').onchange = showFile

// --- the message box

const pickModel = words => {
  const found = words && [...$('models').options].find(({ value, text }) => `${value} ${text}`.toLowerCase().includes(words.toLowerCase()))
  if (!found) return note(`Models: ${[...$('models').options].map(({ text }) => text).join(', ')}`)
  $('models').value = found.value
  $('models').onchange()
}
const pickEffort = level => {
  if (![...$('efforts').options].some(({ value }) => value === level)) return note(`Effort can be: ${[...$('efforts').options].map(({ value }) => value).join(', ') || 'not set for this model'}`)
  $('efforts').value = level
  $('efforts').onchange()
}
const menu = createMenu({
  input, list: $('menu'),
  commands: () => [
    { name: 'new', about: 'Start a new chat', run: () => open(kernel.route.href(''), '_top') },
    { name: 'model', about: 'Choose the model', takes: true, run: pickModel },
    { name: 'effort', about: 'Choose how hard it thinks', takes: true, run: pickEffort },
    { name: 'compact', about: 'Summarise the older messages for the model', run: compactNow },
    { name: 'files', about: 'Look at my source code', run: showFiles },
    { name: 'versions', about: 'Go back to an earlier version of me', run: () => kernel.versions() },
    { name: 'account', about: 'Sign in or change account', run: () => kernel.signIn() },
    { name: 'help', about: 'Keys and commands', run: () => note('Enter sends, Shift+Enter makes a new line, Escape stops, ↑ brings back your last message. ! runs JavaScript in this page. Messages you send while I work are read at the next step.') },
  ],
})

$('composer').onsubmit = event => {
  event.preventDefault()
  const text = input.value
  input.value = ''
  submit(text)
  if (running) $('send').hidden = true
}
input.oninput = () => { if (running) $('send').hidden = !input.value.trim() }
input.onkeydown = event => {
  if (event.isComposing || menu.key(event)) return
  if (event.key === 'Enter' && !event.shiftKey) { event.preventDefault(); $('composer').requestSubmit() }
  if (event.key === 'ArrowUp' && !input.value) {
    input.value = chat.transcript.findLast(entry => entry.role === 'user')?.text ?? ''
    event.preventDefault()
  }
}
$('card').onclick = event => { if (event.target === $('card') || event.target === $('tools')) input.focus() }
$('stop').onclick = () => running?.abort()
addEventListener('keydown', event => { if (event.key === 'Escape' && !event.isComposing && !event.defaultPrevented) running?.abort() })

// --- account

let current = null // the chosen model

async function showModels() {
  $('models').hidden = $('efforts').hidden = true
  if (!kernel.llm.status().signedIn) return
  try {
    const { models, selected, effort } = await kernel.llm.models()
    current = models.find(({ id }) => id === selected)
    $('models').replaceChildren(...models.map(({ id, label }) => new Option(label, id, false, id === selected)))
    $('models').hidden = false
    const levels = current?.efforts ?? []
    $('efforts').replaceChildren(...levels.map(level => new Option(level, level, false, level === effort)))
    $('efforts').hidden = !levels.length
    if (chat) showContext()
  } catch (error) { if (kernel.mode !== 'probe') showError(error) }
}
$('models').onchange = async () => { await kernel.llm.selectModel($('models').value); showModels() }
$('efforts').onchange = () => kernel.llm.selectEffort($('efforts').value)
kernel.llm.onChange(showModels)

// --- start

$('ideas').append(...IDEAS.map(text => element('li', {}, element('button', { type: 'button', textContent: text, onclick: () => submit(text) }))))
kernel.route.onChange(openChat)
await openChat()
showModels()
kernel.ready()

if (kernel.mode !== 'probe') {
  const notice = kernel.takeNotice()
  if (notice) chat.queue.push(`[kernel] ${notice}`)
  if (chat.resume) go()
}
