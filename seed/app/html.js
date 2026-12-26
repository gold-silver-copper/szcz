// The model answers in HTML. This keeps the parts that show something and drops
// the parts that do something: scripts, handlers, styles, forms and anything
// that loads from the network, which could carry your data away.
const TAGS = new Set(('a abbr b blockquote br caption cite code col colgroup dd del details dfn div dl dt em figcaption figure ' +
  'h1 h2 h3 h4 h5 h6 hr i img ins kbd li mark meter ol p pre progress q s samp small span strong sub summary sup table tbody ' +
  'td tfoot th thead time tr u ul var wbr svg g path rect circle ellipse line polyline polygon text tspan title').split(' '))
const DROPPED = new Set('script style template iframe object embed noscript textarea select link meta base'.split(' '))
const ATTRIBUTES = new Set(('alt border colspan rowspan scope span start reversed value max min low high optimum open title datetime width height ' +
  'viewbox d x y x1 y1 x2 y2 cx cy r rx ry dx dy points transform fill stroke stroke-width stroke-linecap stroke-linejoin ' +
  'font-size text-anchor opacity').split(' '))

function allowed(tag, name, value) {
  if (tag === 'a' && name === 'href') return /^(https?:|mailto:)/i.test(value)
  if (tag === 'img' && name === 'src') return /^data:image\//i.test(value)
  if (tag === 'code' && name === 'class') return /^language-\w+$/.test(value)
  return ATTRIBUTES.has(name) && !/url\s*\(/i.test(value)
}

function clean(parent) {
  for (const node of [...parent.children]) {
    const tag = node.localName.toLowerCase()
    if (DROPPED.has(tag)) { node.remove(); continue }
    clean(node)
    if (!TAGS.has(tag)) { node.replaceWith(...node.childNodes); continue }
    for (const { name, value } of [...node.attributes]) if (!allowed(tag, name.toLowerCase(), value)) node.removeAttribute(name)
    if (tag === 'a') { node.target = '_blank'; node.rel = 'noopener noreferrer' }
  }
}

/** Safe nodes for model output. It may be cut off anywhere, as it is while streaming. */
export function html(source) {
  // Nothing in a parsed document runs or loads until it is put in the page.
  const { body } = new DOMParser().parseFromString(source, 'text/html')
  clean(body)
  if (!body.children.length) { // a model that ignored us and wrote plain text
    const text = document.createElement('p')
    text.style.whiteSpace = 'pre-wrap'
    text.append(source.trim())
    return text
  }
  const out = document.createDocumentFragment()
  out.append(...body.childNodes)
  return out
}
