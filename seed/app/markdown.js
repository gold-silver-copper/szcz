// A small Markdown renderer. It builds DOM nodes, so model text never becomes HTML.
const element = (tag, ...children) => { const node = document.createElement(tag); node.append(...children); return node }

function inline(text) {
  const nodes = []
  const pattern = /`([^`\n]+)`|\*\*([^*\n]+)\*\*|\[([^\]\n]+)\]\((https?:\/\/[^\s)]+)\)/g
  let end = 0
  for (const match of text.matchAll(pattern)) {
    nodes.push(text.slice(end, match.index))
    if (match[1] != null) nodes.push(element('code', match[1]))
    else if (match[2] != null) nodes.push(element('strong', match[2]))
    else nodes.push(Object.assign(element('a', match[3]), { href: match[4], target: '_blank', rel: 'noopener' }))
    end = match.index + match[0].length
  }
  nodes.push(text.slice(end))
  return nodes
}

export function markdown(text) {
  const out = document.createDocumentFragment()
  let list = null
  let paragraph = []
  const flush = () => {
    if (paragraph.length) out.append(element('p', ...inline(paragraph.join('\n'))))
    paragraph = []
    list = null
  }
  const lines = text.split('\n')
  for (let i = 0; i < lines.length; i++) {
    const line = lines[i]
    if (/^\s*```/.test(line)) {
      flush()
      const code = []
      while (++i < lines.length && !/^\s*```/.test(lines[i])) code.push(lines[i])
      out.append(element('pre', element('code', code.join('\n'))))
      continue
    }
    const heading = line.match(/^#{1,6}\s+(.*)/)
    const item = line.match(/^\s*(?:([-*])|\d+[.)])\s+(.*)/)
    if (heading) { flush(); out.append(element('h3', ...inline(heading[1]))) }
    else if (item) {
      const tag = item[1] ? 'UL' : 'OL'
      if (list?.tagName !== tag) { flush(); list = element(tag); out.append(list) }
      list.append(element('li', ...inline(item[2])))
    } else if (!line.trim()) flush()
    else { if (list) flush(); paragraph.push(line) }
  }
  flush()
  return out
}
