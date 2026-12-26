// The / menu over the message box. Enter or Tab picks, Escape closes.
import { element } from './view.js'

export function createMenu({ input, list, commands }) {
  let shown = []
  let at = 0

  function draw() {
    const typed = /^\/(\S*)$/.exec(input.value)
    shown = typed ? commands().filter(({ name }) => name.startsWith(typed[1].toLowerCase())) : []
    at = Math.min(at, Math.max(0, shown.length - 1))
    list.hidden = !shown.length
    list.replaceChildren(...shown.map((command, i) => {
      const item = element('li', { role: 'option', ariaSelected: String(i === at) }, element('b', { textContent: '/' + command.name }), ' ', element('span', { textContent: command.about }))
      item.onpointerdown = event => { event.preventDefault(); pick(command) }
      return item
    }))
  }

  function pick(command) {
    if (command.takes) input.value = `/${command.name} `
    else { input.value = ''; command.run('') }
    input.focus()
    draw()
  }

  input.addEventListener('input', () => { at = 0; draw() })
  input.addEventListener('blur', () => { list.hidden = true })
  return {
    /** Whether the key was for the menu. */
    key(event) {
      if (list.hidden) return false
      const move = { ArrowDown: 1, ArrowUp: -1 }[event.key]
      if (move) at = (at + move + shown.length) % shown.length
      else if (event.key === 'Enter' || event.key === 'Tab') { event.preventDefault(); pick(shown[at]); return true }
      else if (event.key === 'Escape') { list.hidden = true; return true }
      else return false
      event.preventDefault()
      draw()
      return true
    },
    /** Runs "/name words". Returns false if there is no such command. */
    run(text) {
      const [, name, rest] = /^\/(\S+)\s*(.*)$/s.exec(text) ?? []
      const command = commands().find(known => known.name === name?.toLowerCase())
      command?.run(rest.trim())
      return Boolean(command)
    },
  }
}
