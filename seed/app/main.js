import { run } from './agent.js'
import { markdown } from './markdown.js'
import { systemPrompt } from './prompt.js'
import { tools } from './tools.js'

const kernel = parent.szcz.connect(window)
const $ = id => document.getElementById(id)
const [log, input, stop, working, chats, models, provider, usage] = ['log', 'input', 'stop', 'working', 'chats', 'models', 'provider', 'usage'].map($)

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
const files = await kernel.fs.list()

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
  chats.replaceChildren(...[...known ? [] : [{ id: chat.id, title: 'untitled' }], ...index].map(({ id, title }) => new Option(title, id, false, id === chat.id)))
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

const views = new Map() // tool call id -> its block
let expanded = false // ctrl+o opens or closes every block; a click does one
let live = null

const span = (className, textContent) => element('span', { className, textContent })
const bold = textContent => element('b', { textContent })

function follow(change) {
  const atEnd = log.scrollHeight - log.scrollTop - log.clientHeight < 80
  change()
  if (atEnd) log.scrollTop = log.scrollHeight
}

const readArgs = args => { try { return JSON.parse(args || '{}') } catch { return {} } }
const HINT = 'ctrl+o to expand'
const lines = (count, which) => `${count} ${which} line${count === 1 ? '' : 's'}`

/** Some of the lines, and a note of how many are missing. */
function preview(text, count, open, fromEnd = false) {
  const all = text.replace(/\n+$/, '').split('\n')
  const hidden = all.length - count
  if (open || hidden <= 0) return [all.join('\n')]
  return fromEnd
    ? [`... (${lines(hidden, 'earlier')}, ${HINT})\n`, all.slice(-count).join('\n')]
    : [all.slice(0, count).join('\n'), `\n... (${lines(hidden, 'more')}, ${HINT})`]
}

function drawTool(view) {
  const { call: { name }, args, result, open, node } = view
  const failed = result?.error
  const output = (...children) => element('div', { className: 'output' }, ...children)
  const took = () => result.ms == null ? [] : [`\n\nTook ${(result.ms / 1000).toFixed(1)}s`]
  const parts = []
  if (name === 'js') {
    const [first, ...rest] = (args.code ?? '').trim().split('\n')
    parts.push(bold(`> ${open || !rest.length ? [first, ...rest].join('\n') : first}`), span('dim', ` (${args.where}${open || !rest.length ? '' : `, ${lines(rest.length, 'more')}, ${HINT}`})`))
    if (result) parts.push(output(...preview(result.text, 5, open, true), ...took()))
  } else {
    parts.push(bold(name), ' ', span('accent', args.path ?? args.note ?? ''))
    if (name === 'read' && result && !failed && !open) parts.push(span('dim', ` (${HINT})`))
    if (name === 'write' && args.content) parts.push(output(...preview(args.content, 10, open)))
    if (name === 'edit' && args.old_text != null) {
      const marked = (text, sign) => text.split('\n').map(line => `${sign} ${line}\n`).join('')
      parts.push(output(span('removed', marked(args.old_text, '-')), span('added', marked(args.new_text ?? '', '+').trimEnd())))
    }
    if (result && (failed || name === 'apply' || (name === 'read' && open) || !['read', 'write', 'edit'].includes(name))) {
      parts.push(output(...preview(result.text, 10, open), ...name === 'apply' ? took() : []))
    }
  }
  node.className = `tool ${!result ? '' : failed ? 'failure' : 'success'}`
  node.replaceChildren(...parts)
}

function drawEntry(entry) {
  if (entry.role === 'user') return log.append(element('div', { className: 'user', textContent: entry.text }))
  if (entry.role === 'tool') {
    const view = views.get(entry.id)
    if (view) { view.result = entry; drawTool(view) }
    return
  }
  if (entry.text) log.append(element('div', { className: 'assistant' }, markdown(entry.text)))
  for (const call of entry.calls) {
    const view = { call, args: readArgs(call.args), result: null, open: expanded, node: element('div') }
    view.node.onclick = () => { if (getSelection().isCollapsed) { view.open = !view.open; drawTool(view) } }
    views.set(call.id, view)
    drawTool(view)
    log.append(view.node)
  }
}

const key = (name, action) => [span('dim', name), span('muted', ` ${action}`)]

function drawHello() {
  const hints = [['escape', 'interrupt'], ['enter', 'send'], ['shift+enter', 'new line'], ['ctrl+o', 'more']]
  const section = (title, ...children) => element('section', {}, element('h2', { textContent: `[${title}]` }), ...children)
  log.append(element('div', { className: 'hello' },
    element('p', {}, ...hints.flatMap(([name, action], i) => [...i ? [span('muted', ' · ')] : [], ...key(name, action)])),
    element('section', {}, element('p', { className: 'dim', style: 'margin: 0', textContent: 'This page can rewrite itself. Ask for a change and it edits its own code. Every version is kept.' })),
    section('Files', element('p', { className: 'dim', textContent: files.map(path => path.replace(/^app\//, '')).join(', ') })),
    section('Try', element('div', { className: 'ideas' }, ...IDEAS.map(text => element('button', { type: 'button', textContent: text, onclick: () => submit(text) }))))))
}

const short = count => count < 1000 ? `${count}` : count < 1e6 ? `${(count / 1000).toFixed(count < 1e4 ? 1 : 0)}k` : `${(count / 1e6).toFixed(1)}M`

function drawUsage() {
  const total = { input: 0, output: 0, cached: 0 }
  for (const entry of chat.transcript) for (const kind in total) total[kind] += entry.usage?.[kind] ?? 0
  usage.textContent = [['↑', total.input], ['↓', total.output], ['R', total.cached]].filter(([, count]) => count).map(([sign, count]) => sign + short(count)).join(' ')
}

function draw() {
  log.replaceChildren()
  views.clear()
  live = null
  drawHello()
  chat.transcript.forEach(drawEntry)
  drawUsage()
  log.scrollTop = chat.transcript.length ? log.scrollHeight : 0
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

const FRAMES = '⠋⠙⠹⠸⠼⠴⠦⠧⠇⠏'
let spinner

/** Shows the spinner in the editor's border until the returned function is called. */
function spin() {
  const still = matchMedia('(prefers-reduced-motion: reduce)').matches
  let frame = 0
  const step = () => { working.textContent = `${FRAMES[frame++ % FRAMES.length]} Working...` }
  clearInterval(spinner)
  step()
  if (!still) spinner = setInterval(step, 80)
  working.hidden = stop.hidden = false
  return () => { clearInterval(spinner); working.hidden = stop.hidden = true }
}

async function go() {
  const controller = running = new AbortController()
  const mine = chat
  const current = work => (...args) => { if (chat === mine) work(...args) }
  const settle = spin()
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
          drawUsage()
        })),
      },
    })
  } catch (error) {
    if (!controller.signal.aborted) current(showError)(error)
  } finally {
    if (running === controller) { running = null; settle() }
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
addEventListener('keydown', event => {
  if (event.key === 'Escape' && !event.isComposing) running?.abort()
  if (event.key.toLowerCase() === 'o' && event.ctrlKey && !event.shiftKey && !event.altKey) {
    event.preventDefault()
    expanded = !expanded
    follow(() => views.forEach(view => { view.open = expanded; drawTool(view) }))
  }
})

// --- account

async function showModels() {
  const status = kernel.llm.status()
  models.hidden = true
  provider.textContent = status.signedIn ? `(${status.provider})` : 'not signed in'
  if (!status.signedIn) return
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
