import { run } from './agent.js'
import { markdown } from './markdown.js'
import { systemPrompt } from './prompt.js'
import { tools } from './tools.js'

const kernel = parent.szcz.connect(window)
const $ = id => document.getElementById(id)
const [log, input, send, stop, chats, models] = ['log', 'input', 'send', 'stop', 'chats', 'models'].map($)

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

// --- chats

let index = await kernel.kv.get('chats') ?? []
let chat = await kernel.kv.get('chat:' + await kernel.kv.get('current')) ?? blank()
let running = null

function blank() { return { id: crypto.randomUUID(), title: '', transcript: [], queue: [], resume: false } }

async function save() {
  chat.title ||= chat.transcript.find(entry => entry.role === 'user')?.text.slice(0, 60) ?? ''
  if (!chat.title) return
  await kernel.kv.set('chat:' + chat.id, chat)
  await kernel.kv.set('current', chat.id)
  if (index[0]?.id !== chat.id) {
    index = [{ id: chat.id, title: chat.title }, ...index.filter(({ id }) => id !== chat.id)]
    await kernel.kv.set('chats', index)
    listChats()
  }
}

function listChats() {
  const known = index.some(({ id }) => id === chat.id)
  chats.replaceChildren(...[...known ? [] : [{ id: chat.id, title: 'New chat' }], ...index].map(({ id, title }) => new Option(title, id, false, id === chat.id)))
}

chats.onchange = async () => {
  running?.abort()
  chat = await kernel.kv.get('chat:' + chats.value) ?? blank()
  await kernel.kv.set('current', chat.id)
  draw()
}

$('new').onclick = async () => {
  running?.abort()
  chat = blank()
  await kernel.kv.delete('current')
  listChats()
  draw()
  input.focus()
}

// --- drawing

const toolViews = new Map()
let live = null

function follow(change) {
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80
  change()
  if (atEnd) log.scrollTop = log.scrollHeight
}

function describe({ name, args }) {
  let parsed = {}
  try { parsed = JSON.parse(args || '{}') } catch {}
  const detail = parsed.path ?? parsed.note ?? parsed.code?.trim().split('\n')[0] ?? ''
  return { title: `${name} ${detail}`, body: parsed.code ?? parsed.content ?? parsed.new_text ?? '' }
}

function drawEntry(entry) {
  log.querySelector('.hello')?.remove()
  if (entry.role === 'user') return log.append(element('div', { className: 'user', textContent: entry.text }))
  if (entry.role === 'tool') return toolViews.get(entry.id)?.append(element('pre', { textContent: entry.text }))
  if (entry.text) log.append(element('div', { className: 'assistant' }, markdown(entry.text)))
  for (const call of entry.calls) {
    const { title, body } = describe(call)
    const view = element('details', { className: 'tool' }, element('summary', { textContent: title }), ...body ? [element('pre', { textContent: body })] : [])
    toolViews.set(call.id, view)
    log.append(view)
  }
}

function draw() {
  log.replaceChildren()
  toolViews.clear()
  live = null
  if (!chat.transcript.length) {
    log.append(element('section', { className: 'hello' },
      element('h1', { textContent: 'This page can rewrite itself.' }),
      element('p', { textContent: 'Ask for a change and it edits its own code. Every version is kept, so you can always go back.' }),
      element('div', { className: 'ideas' }, ...IDEAS.map(text => element('button', { type: 'button', textContent: text, onclick: () => submit(text) })))))
  }
  chat.transcript.forEach(drawEntry)
  log.scrollTop = log.scrollHeight
}

function drawDelta(delta) {
  if (!live) {
    live = { text: '', node: element('div', { className: 'assistant' }), drawn: true }
    log.append(live.node)
  }
  live.text += delta
  if (!live.drawn) return
  live.drawn = false
  const current = live
  requestAnimationFrame(() => { current.drawn = true; follow(() => current.node.replaceChildren(markdown(current.text))) })
}

function showError(error) {
  const box = element('div', { className: 'error', role: 'alert', textContent: error.message })
  if (/usage_limit/.test(error.code)) box.append(' ', element('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener', textContent: 'Manage usage' }))
  follow(() => log.append(box))
}

function show(content) {
  const node = typeof content === 'string' ? document.createRange().createContextualFragment(content) : content
  follow(() => log.append(element('div', { className: 'show' }, node)))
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
  const working = element('p', { className: 'working', textContent: 'Working…' })
  stop.hidden = false
  try {
    const { selected } = await kernel.llm.models()
    if (!selected) throw new Error('This account has no usable models.')
    await run({
      chat: mine, llm: kernel.llm, model: selected, tools, signal: controller.signal,
      system: systemPrompt(await kernel.fs.list()),
      context: { kernel, show },
      save: async () => { if (chat === mine) await save(); else await kernel.kv.set('chat:' + mine.id, mine) },
      on: {
        delta: current(drawDelta),
        entry: current(entry => follow(() => {
          if (entry.role === 'assistant') { live?.node.remove(); live = null }
          drawEntry(entry)
          log.append(working)
        })),
      },
    })
  } catch (error) {
    if (!controller.signal.aborted) current(showError)(error)
  } finally {
    working.remove()
    if (running === controller) { running = null; stop.hidden = true }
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
stop.onclick = () => running?.abort()

// --- account

async function showModels() {
  models.hidden = true
  if (!kernel.llm.status().signedIn) return
  try {
    const { models: list, selected } = await kernel.llm.models()
    models.replaceChildren(...list.map(({ id, label }) => new Option(label, id, false, id === selected)))
    models.hidden = false
  } catch (error) { if (kernel.mode !== 'probe') showError(error) }
}
models.onchange = () => kernel.llm.selectModel(models.value)
kernel.llm.onChange(showModels)

// --- start

listChats()
draw()
showModels()
kernel.ready()

if (kernel.mode !== 'probe') {
  input.focus()
  const notice = kernel.takeNotice()
  if (notice) chat.queue.push(`[kernel] ${notice}`)
  if (chat.resume) go()
}
