// Draws a chat: what you asked, what it thought, what it ran, what it answered.
import { parseArgs } from './ai.js'
import { clearHighlights, highlight, languageOf } from './highlight.js'
import { html } from './html.js'

export const element = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}
// Firefox drops ranges made before their text is in the page, so colouring waits until it is.
let uncoloured = []
const code = (text, language) => { const node = element('code', { textContent: text }); uncoloured.push([node, language]); return element('pre', {}, node) }
const seconds = ms => ms < 10000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
const plain = text => text.replaceAll('**', '') // thoughts come in Markdown

export function createView(log) {
  const steps = new Map() // tool call id -> its line
  let turn, live, thought

  function add(node) {
    if (!turn) log.append(turn = element('section'))
    turn.append(node)
    return node
  }

  function answer(text) {
    const node = element('div', { className: 'answer' }, html(text))
    for (const block of node.querySelectorAll('pre')) {
      const source = block.textContent
      const copy = element('button', { type: 'button', className: 'copy', textContent: 'Copy' })
      copy.onclick = async () => { await navigator.clipboard.writeText(source); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy' }, 1500) }
      block.replaceWith(element('div', { className: 'code' }, copy, code(source, languageOf('.' + block.querySelector('code')?.className.replace('language-', '')))))
    }
    return node
  }

  function step({ id, args }) {
    const { note, code: source } = parseArgs(args)
    const node = element('details', { className: 'step' }, element('summary', { textContent: note ?? 'A step' }), code(source ?? args, 'js'))
    node.dataset.state = 'waiting'
    steps.set(id, node)
    return node
  }

  function draw(entry) {
    if (entry.role === 'user') {
      turn = live = thought = null
      const [first, ...rest] = entry.text.split('\n')
      const ran = first.startsWith('! ')
      add(element('h2', { textContent: ran ? first : entry.text }))
      if (ran) add(element('pre', { className: 'output', textContent: rest.join('\n').trim() }))
    } else if (entry.role === 'summary') {
      add(element('details', { className: 'thought' }, element('summary', { textContent: 'Everything above is summarised for the model' }), element('div', {}, html(entry.text))))
    } else if (entry.role === 'assistant') {
      live?.node.remove()
      if (entry.thought) {
        const node = thought ?? add(element('details', { className: 'thought' }, element('summary'), element('p')))
        node.open = false
        node.firstChild.textContent = `Thought for ${seconds(entry.thought.ms)}`
        node.lastChild.textContent = plain(entry.thought.text)
      }
      live = thought = null
      if (entry.text) add(answer(entry.text))
      if (entry.stopped) add(element('p', { className: 'note', textContent: 'Stopped before the end.' }))
      entry.calls.forEach(call => add(step(call)))
    } else {
      const node = steps.get(entry.id)
      if (!node) return
      node.dataset.state = entry.error ? 'failed' : 'done'
      if (entry.ms > 99) node.firstChild.append(element('time', { textContent: seconds(entry.ms) }))
      node.append(element('pre', { className: 'output', textContent: entry.text }))
    }
  }

  return {
    clear() { log.replaceChildren(); steps.clear(); clearHighlights(); turn = live = thought = null },
    add,

    entry(entry) {
      draw(entry)
      for (const [node, language] of uncoloured) highlight(node, language)
      uncoloured = []
    },

    running(id) { const node = steps.get(id); if (node) node.dataset.state = 'running' },

    thinking(delta) {
      thought ??= add(element('details', { className: 'thought', open: true }, element('summary', { textContent: 'Thinking' }), element('p')))
      thought.lastChild.append(plain(delta))
    },

    writing(delta, follow) {
      live ??= { text: '', node: add(element('div', { className: 'answer live' })) }
      live.text += delta
      const current = live
      current.frame ??= requestAnimationFrame(() => { current.frame = null; follow(() => current.node.replaceChildren(html(current.text))) })
    },
  }
}
