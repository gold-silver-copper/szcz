import { run } from './agent.js'
import { html } from './html.js'
import { systemPrompt } from './prompt.js'
import { drawSelf } from './self.js'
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
  if (index[0]?.id !== saved.id) await kernel.kv.set('chats', [{ id: saved.id, title: saved.title }, ...index.filter(({ id }) => id !== saved.id)])
  if (saved === chat && kernel.route.get() !== saved.id) kernel.route.push(saved.id)
  if (saved === chat) showPlace()
}

function showPlace() {
  const started = chat.transcript.length > 0
  $('intro').hidden = $('home').hidden = started
  $('self').classList.toggle('small', started)
  kernel.route.title(started ? chat.title : '')
}

// --- drawing

const results = new Map() // tool call id -> where its result goes
let speaker = null
let live = null

function follow(change) {
  const page = document.scrollingElement
  const atEnd = page.scrollHeight - page.scrollTop - page.clientHeight < 80
  change()
  if (atEnd) page.scrollTop = page.scrollHeight
}

function speak(name) {
  if (speaker !== name) log.append(element('h2', { textContent: name }))
  speaker = name
}

function drawCall({ id, name, args }) {
  let input = {}
  try { input = JSON.parse(args || '{}') } catch {}
  const about = input.path ?? input.note ?? input.code?.trim().split('\n')[0] ?? ''
  const summary = element('summary', {}, `${name} `, element('code', { textContent: about.length > 70 ? about.slice(0, 70) + '…' : about }))
  const details = element('details', {}, summary)
  if (name === 'edit') details.append(element('pre', {}, element('del', { textContent: input.old_text }), '\n', element('ins', { textContent: input.new_text })))
  else if (input.code ?? input.content) details.append(element('pre', {}, element('code', { textContent: input.code ?? input.content })))
  results.set(id, details)
  log.append(details)
}

function drawEntry(entry) {
  if (entry.role === 'tool') {
    const details = results.get(entry.id)
    if (entry.error) details?.querySelector('summary').append(' ', element('strong', { textContent: 'failed' }))
    return details?.append(element('pre', {}, element('samp', { textContent: entry.text })))
  }
  if (entry.role === 'user') {
    speak(entry.text.startsWith('[kernel]') ? 'Kernel' : 'You')
    return log.append(element('p', { className: 'said', textContent: entry.text, style: 'white-space: pre-wrap' }))
  }
  speak('szcz')
  if (entry.text) log.append(html(entry.text))
  entry.calls.forEach(drawCall)
}

// The light on the picture moves with every piece of text that arrives.
let light = 0
const shine = () => $('self').style.setProperty('--light', light += 2)

function drawDelta(delta) {
  shine()
  if (!live) {
    speak('szcz')
    live = { text: '', node: element('div'), drawn: true }
    log.append(live.node)
  }
  live.text += delta
  if (!live.drawn) return
  live.drawn = false
  const current = live
  requestAnimationFrame(() => { current.drawn = true; follow(() => current.node.replaceChildren(html(current.text))) })
}

function drawUsage() {
  let [sent, received] = [0, 0]
  for (const { usage } of chat.transcript) { sent += (usage?.input ?? 0) + (usage?.cached ?? 0); received += usage?.output ?? 0 }
  $('usage').textContent = sent ? `${sent.toLocaleString()} tokens sent, ${received.toLocaleString()} received` : ''
}

async function draw() {
  log.replaceChildren()
  results.clear()
  speaker = live = null
  chat.transcript.forEach(drawEntry)
  drawUsage()
  const index = await kernel.kv.get('chats') ?? []
  $('chats').replaceChildren(...index.length
    ? index.map(({ id, title }) => element('li', {}, element('a', { href: kernel.route.href(id), target: '_top', textContent: title })))
    : [element('li', { textContent: 'None yet' })])
  showPlace()
  document.scrollingElement.scrollTop = chat.transcript.length ? document.scrollingElement.scrollHeight : 0
}

function showError(error) {
  const box = element('p', { role: 'alert' }, element('strong', { textContent: 'Error: ' }), error.message)
  if (/usage_limit/.test(error.code)) box.append(' ', element('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener', textContent: 'Manage usage' }))
  follow(() => log.append(box))
}

/** For the js tool: puts live content, unlike an answer, in the chat. */
function show(content) {
  const node = typeof content === 'string' ? document.createRange().createContextualFragment(content) : content
  follow(() => log.append(element('figure', {}, node)))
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
  $('self').classList.add('busy')
  const pulse = setInterval(shine, 500) // also while it thinks without writing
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
          drawUsage()
          if (entry.role === 'tool') drawSelf($('self'), kernel.fs)
        })),
      },
    })
  } catch (error) {
    if (!controller.signal.aborted) current(showError)(error)
  } finally {
    clearInterval(pulse)
    if (running === controller) { running = null; $('stop').hidden = true; $('self').classList.remove('busy') }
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
  $('model').hidden = true
  if (!kernel.llm.status().signedIn) return
  try {
    const { models, selected } = await kernel.llm.models()
    $('models').replaceChildren(...models.map(({ id, label }) => new Option(label, id, false, id === selected)))
    $('model').hidden = false
  } catch (error) { if (kernel.mode !== 'probe') showError(error) }
}
$('models').onchange = () => kernel.llm.selectModel($('models').value)
kernel.llm.onChange(showModels)

// --- start

$('ideas').append(...IDEAS.map(text => element('li', {}, element('button', { type: 'button', textContent: text, onclick: () => submit(text) }))))
kernel.route.onChange(openChat)
await drawSelf($('self'), kernel.fs)
await openChat()
showModels()
kernel.ready()

if (kernel.mode !== 'probe') {
  const notice = kernel.takeNotice()
  if (notice) chat.queue.push(`[kernel] ${notice}`)
  if (chat.resume) go()
}
