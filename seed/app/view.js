// Draws a chat: what you asked, what it thought, what it did, what it answered.
import { parseArgs } from './ai.js'
import { clearHighlights, highlight, languageOf } from './highlight.js'
import { html } from './html.js'

export const element = (tag, props = {}, ...children) => {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}
const span = (className, textContent) => element('span', { className, textContent })
// Firefox drops ranges made before their text is in the page, so colouring waits until it is.
let uncoloured = []
const code = (text, language, tag = 'code') => { const node = element(tag, { textContent: text }); uncoloured.push([node, language]); return node }
export const seconds = ms => ms < 10000 ? `${(ms / 1000).toFixed(1)}s` : `${Math.round(ms / 1000)}s`
const plain = text => text.replaceAll('**', '') // thoughts come in Markdown

/** The lines that differ, with the equal ones around them left out. */
export function diff(before, after) {
  const [removed, added] = [before.split('\n'), after.split('\n')]
  while (removed.length && added.length && removed[0] === added[0]) { removed.shift(); added.shift() }
  while (removed.length && added.length && removed.at(-1) === added.at(-1)) { removed.pop(); added.pop() }
  return { removed, added }
}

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
      const named = block.querySelector('code')?.className.replace('language-', '')
      const copy = element('button', { type: 'button', className: 'copy', textContent: 'Copy' })
      copy.onclick = async () => { await navigator.clipboard.writeText(source); copy.textContent = 'Copied'; setTimeout(() => { copy.textContent = 'Copy' }, 1500) }
      block.replaceWith(element('div', { className: 'code' }, copy, element('pre', {}, code(source, languageOf('.' + named)))))
    }
    return node
  }

  function step({ id, name, args }) {
    const input = parseArgs(args)
    const summary = element('summary', {}, element('i'), element('b', { textContent: name }), ' ')
    const node = element('details', { className: 'step' }, summary)
    node.dataset.state = 'waiting'
    const about = input.path ?? input.note ?? input.query ?? input.code?.trim().split('\n')[0] ??
      (name === 'use' ? input.steps?.map(step => [step.do, step.text, step.on].filter(Boolean).join(' ')).join(', ') || 'look' : '')
    summary.append(element(input.note ? 'span' : 'code', { textContent: about.replace(/^app\//, '') }))
    const language = languageOf(input.path)
    if (name === 'edit' && input.old_text != null) {
      const { removed, added } = diff(input.old_text, input.new_text ?? '')
      if (added.length) summary.append(span('added', `+${added.length}`))
      if (removed.length) summary.append(span('removed', `−${removed.length}`))
      const lines = (all, className) => all.map(line => { const row = code(line || ' ', language, 'div'); row.className = className; return row })
      node.append(element('pre', { className: 'diff' }, ...lines(removed, 'removed'), ...lines(added, 'added')))
    } else if (input.content != null || input.code != null) {
      const text = input.content ?? input.code
      if (name === 'write') summary.append(span('added', `+${text.split('\n').length}`))
      node.append(element('pre', {}, code(text, language ?? (input.code ? 'js' : undefined))))
    }
    steps.set(id, node)
    return node
  }

  function draw(entry) {
    if (entry.role === 'user') {
      turn = live = thought = null
      const [first, ...rest] = entry.text.split('\n')
      const ran = first.startsWith('! ')
      add(element('h2', { className: ran || entry.text.length > 200 ? 'long' : '', textContent: ran ? first : entry.text }))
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
      if (entry.image) node.append(element('img', { src: entry.image, alt: 'What the draft looks like' }))
      node.append(element('pre', { className: 'output', textContent: entry.text }))
      if (entry.error) node.open = true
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
