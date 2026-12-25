import { run } from './agent.js'
import { html } from './html.js'
import { systemPrompt } from './prompt.js'
import { tools } from './tools.js'

const kernel = parent.szcz.connect(window)
const $ = id => document.getElementById(id)
const log = $('log')
const input = $('input')

const IDEAS = [
  'Turn yourself into a 1980s amber terminal',
  'Add a synth I can play with my keyboard',
  'Add a microphone button so I can talk to you',
  'Put a WebGL shader behind this chat',
  'Explain how you work, from your own source',
]

const element = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}

// --- chats: each has its own address, and the address without one is the home page

let chat
let running = null

async function openChat() {
  const id = kernel.route.get()
  if (chat && id === chat.id) return
  running?.abort()
  chat = (id && await kernel.kv.get('chat:' + id)) || { id: crypto.randomUUID(), title: '', transcript: [], queue: [], resume: false }
  await draw()
}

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
  $('intro').hidden = $('home').hidden = started
  kernel.route.title(started ? chat.title : '')
}

// --- drawing

const results = new Map() // tool call id -> where its result goes
let turn = null // the section of one request and everything that came of it
let steps = null // the tool calls in a row, folded into one line in the margin
let live = null

function follow(change) {
  const page = document.scrollingElement
  const atEnd = page.scrollHeight - page.scrollTop - page.clientHeight < 80
  change()
  if (atEnd) page.scrollTop = page.scrollHeight
}

function add(node) {
  if (!turn) log.append(turn = element('section'))
  turn.append(node)
}

/** Replaces the name of the current step by how many there were. */
function endSteps() {
  if (!steps) return
  const calls = [...steps.children].slice(1)
  const failed = calls.filter(call => call.dataset.failed).length
  if (failed) steps.classList.add('failed')
  steps.firstChild.textContent = `${calls.length} step${calls.length === 1 ? '' : 's'}${failed ? `, ${failed} failed` : ''}`
  steps = null
}

function drawCall({ id, name, args }) {
  let input = {}
  try { input = JSON.parse(args || '{}') } catch {}
  const about = input.path ?? input.note ?? input.code?.trim().split('\n')[0] ?? ''
  const title = `${name} ${about.length > 60 ? about.slice(0, 60) + '…' : about}`
  const call = element('details', {}, element('summary', { textContent: title }))
  if (name === 'edit') call.append(element('pre', {}, element('del', { textContent: input.old_text }), '\n', element('ins', { textContent: input.new_text })))
  else if (input.code ?? input.content) call.append(element('pre', { textContent: input.code ?? input.content }))
  results.set(id, call)
  if (!steps) add(steps = element('details', { className: 'steps' }, element('summary')))
  steps.firstChild.textContent = title
  steps.append(call)
}

function drawEntry(entry) {
  if (entry.role === 'tool') {
    const call = results.get(entry.id)
    if (entry.error && call) { call.dataset.failed = true; call.className = 'failed'; call.firstChild.append(' (failed)') }
    return call?.append(element('pre', { textContent: entry.text }))
  }
  if (entry.role === 'user' || entry.text) endSteps()
  if (entry.role === 'user') {
    turn = null
    return add(element('h2', { className: entry.text.length > 160 ? 'long' : '', textContent: entry.text, style: 'white-space: pre-wrap' }))
  }
  if (entry.text) add(element('div', { className: 'answer' }, html(entry.text)))
  entry.calls.forEach(drawCall)
}

function drawDelta(delta) {
  if (!live) {
    endSteps()
    live = { text: '', node: element('div', { className: 'answer' }), drawn: true }
    add(live.node)
  }
  live.text += delta
  if (!live.drawn) return
  live.drawn = false
  const current = live
  requestAnimationFrame(() => { current.drawn = true; follow(() => current.node.replaceChildren(html(current.text))) })
}

async function draw() {
  log.replaceChildren()
  results.clear()
  turn = steps = live = null
  chat.transcript.forEach(drawEntry)
  endSteps()
  const index = await kernel.kv.get('chats') ?? []
  $('chats').replaceChildren(...index.map(({ id, title, time }) => element('li', {},
    element('a', { href: kernel.route.href(id), target: '_top', textContent: title }),
    ...time ? [element('time', { textContent: new Date(time).toLocaleDateString(undefined, { day: 'numeric', month: 'short' }) })] : [])))
  $('earlier').hidden = !index.length
  showPlace()
  document.scrollingElement.scrollTop = chat.transcript.length ? document.scrollingElement.scrollHeight : 0
}

function showError(error) {
  const box = element('p', { role: 'alert', className: 'error' }, error.message)
  if (/usage_limit/.test(error.code)) box.append(' ', element('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener', textContent: 'Manage usage' }))
  follow(() => add(box))
}

/** For the js tool: puts live content, unlike an answer, in the chat. */
function show(content) {
  const node = typeof content === 'string' ? document.createRange().createContextualFragment(content) : content
  follow(() => add(element('figure', { style: 'margin: 0 0 1rem' }, node)))
}

// --- running

async function submit(text) {
  if (!text.trim()) return
  if (!kernel.llm.status().signedIn) { input.value = text; return kernel.signIn() }
  chat.queue.push(text)
  if (!running) await go()
}

async function go() {
  const controller = running = new AbortController()
  const mine = chat
  const current = work => (...args) => { if (chat === mine) work(...args) }
  $('stop').hidden = false
  try {
    const { selected } = await kernel.llm.models()
    if (!selected) throw new Error('This account has no usable models.')
    await run({
      chat: mine, llm: kernel.llm, model: selected, tools, signal: controller.signal,
      system: systemPrompt(await kernel.fs.list()),
      context: { kernel, show },
      save: () => save(mine),
      on: {
        delta: current(drawDelta),
        entry: current(entry => follow(() => {
          if (entry.role === 'assistant') { live?.node.remove(); live = null }
          drawEntry(entry)
        })),
      },
    })
  } catch (error) {
    if (!controller.signal.aborted) current(showError)(error)
  } finally {
    if (running === controller) { running = null; $('stop').hidden = true; endSteps() }
  }
}

$('composer').onsubmit = event => {
  event.preventDefault()
  const text = input.value
  input.value = ''
  submit(text)
}
input.onkeydown = event => {
  if (event.key === 'Enter' && !event.shiftKey && !event.isComposing) { event.preventDefault(); $('composer').requestSubmit() }
}
$('stop').onclick = () => running?.abort()
addEventListener('keydown', event => { if (event.key === 'Escape' && !event.isComposing) running?.abort() })

// --- account

async function showModels() {
  $('models').hidden = true
  if (!kernel.llm.status().signedIn) return
  try {
    const { models, selected } = await kernel.llm.models()
    $('models').replaceChildren(...models.map(({ id, label }) => new Option(label, id, false, id === selected)))
    $('models').hidden = false
  } catch (error) { if (kernel.mode !== 'probe') showError(error) }
}
$('models').onchange = () => kernel.llm.selectModel($('models').value)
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
