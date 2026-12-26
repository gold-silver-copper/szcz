// Syntax colours without markup: ranges for the CSS Custom Highlight API,
// coloured by ::highlight() in style.css. Browsers without it show plain code.
const RULES = {
  js: /(?<comment>\/\/.*|\/\*[^]*?(?:\*\/|$))|(?<string>`(?:\\[^]|[^`\\])*`?|"(?:\\.|[^"\\\n])*"?|'(?:\\.|[^'\\\n])*'?)|(?<keyword>\b(?:async|await|break|case|catch|class|const|continue|default|delete|do|else|export|extends|finally|for|from|function|if|import|in|instanceof|let|new|of|return|static|super|switch|this|throw|try|typeof|var|void|while|yield)\b)|(?<value>\b(?:true|false|null|undefined|NaN|0x[\da-f]+|\d[\d_.]*(?:e[+-]?\d+)?n?)\b)|(?<name>[\w$]+(?=\())/gi,
  css: /(?<comment>\/\*[^]*?(?:\*\/|$))|(?<string>"[^"\n]*"?|'[^'\n]*'?)|(?<keyword>@[\w-]+|!important)|(?<name>--[\w-]+|[\w-]+(?=\s*:\s)|[\w-]+(?=\())|(?<value>#[\da-f]{3,8}\b|-?\b\d[\d.]*(?:%|[a-z]+)?)/gi,
  html: /(?<comment><!--[^]*?(?:-->|$))|(?<keyword><\/?[\w-]+|\/?>)|(?<name>[\w-]+(?==))|(?<string>"[^"]*"|'[^']*')/gi,
}
const KINDS = ['comment', 'string', 'keyword', 'value', 'name']
const works = typeof Highlight === 'function' && CSS.highlights

export function clearHighlights() {
  if (works) for (const kind of KINDS) CSS.highlights.set(kind, new Highlight())
}
clearHighlights()

export const languageOf = path => ({ js: 'js', mjs: 'js', json: 'js', ts: 'js', css: 'css', html: 'html', svg: 'html' })[path?.split('.').pop()]

function guess(text) {
  if (/^\s*</.test(text)) return 'html'
  return /^[^={}()]*[{][^(){}=]*:[^=>]*}/.test(text) ? 'css' : 'js'
}

/** Colours the code in `node`, which must hold a single piece of text. */
export function highlight(node, language) {
  const text = node.firstChild
  if (!works || text?.nodeType !== Node.TEXT_NODE || text.length > 60000) return
  for (const match of text.data.matchAll(RULES[language] ?? RULES[guess(text.data)])) {
    const kind = KINDS.find(name => match.groups[name] !== undefined)
    const range = new Range()
    range.setStart(text, match.index)
    range.setEnd(text, match.index + match[0].length)
    CSS.highlights.get(kind).add(range)
  }
}
