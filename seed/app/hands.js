// Hands and eyes for the draft, which runs beside the chat: a cursor that clicks,
// types and holds keys, and a look at what came of it.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const CONTROLS = 'a, button, input, textarea, select, summary, canvas, [role=button], [contenteditable], [onclick], [tabindex]'
const CODES = { ' ': ['Space', 32], Enter: ['Enter', 13], Escape: ['Escape', 27], Tab: ['Tab', 9], Backspace: ['Backspace', 8], ArrowLeft: ['ArrowLeft', 37], ArrowUp: ['ArrowUp', 38], ArrowRight: ['ArrowRight', 39], ArrowDown: ['ArrowDown', 40] }

const visible = node => { const { width, height } = node.getBoundingClientRect(); return width > 0 && height > 0 && node.checkVisibility?.({ visibilityProperty: true }) !== false }
const label = node => (node.ariaLabel || node.innerText || node.value || node.placeholder || node.title || node.id || '').trim().replace(/\s+/g, ' ').slice(0, 60)
const middle = node => { const { x, y, width, height } = node.getBoundingClientRect(); return [x + width / 2, y + height / 2].map(Math.round) }

/** What `on` means: "x,y", a CSS selector, or words that are on the page. */
function find({ document: page }, on) {
  const point = /^(\d+)\s*,\s*(\d+)$/.exec(on)
  if (point) return { at: point.slice(1).map(Number) }
  let nodes = []
  try { nodes = [...page.querySelectorAll(on)] } catch {} // not a selector
  const says = node => label(node).toLowerCase().includes(on.toLowerCase())
  const node = nodes.find(visible) ?? [...page.querySelectorAll(CONTROLS)].find(node => visible(node) && says(node)) ??
    [...page.body.querySelectorAll('*')].findLast(node => visible(node) && says(node))
  if (!node) throw new Error(`Nothing on the page is "${on}"`)
  node.scrollIntoView({ block: 'nearest' })
  return { node, at: middle(node) }
}

async function point({ document: page }, [x, y]) {
  let cursor = page.getElementById('szcz-cursor')
  if (!cursor) {
    cursor = Object.assign(page.createElement('div'), { id: 'szcz-cursor', ariaHidden: 'true' })
    cursor.style.cssText = 'position:fixed;left:0;top:0;width:18px;height:18px;margin:-9px;border:2px solid #56ffb0;border-radius:50%;background:#56ffb055;box-shadow:0 0 14px #56ffb0;pointer-events:none;z-index:2147483647;transition:translate .25s'
    page.body.append(cursor)
  }
  cursor.style.translate = `${x}px ${y}px`
  await sleep(280)
  cursor.animate?.([{ scale: 1.8 }, { scale: 1 }], 250)
}

const focused = new WeakMap() // window -> where keys go. Really focusing it would take the cursor from the person typing in the chat.

const DO = {
  async click(win, { on }) {
    const { node, at: [clientX, clientY] } = find(win, on)
    await point(win, [clientX, clientY])
    const hit = win.document.elementFromPoint(clientX, clientY)
    if (!hit) throw new Error(`${clientX},${clientY} is outside the page, which is ${win.innerWidth} by ${win.innerHeight}`)
    if (node && !node.contains(hit) && !hit.contains(node)) throw new Error(`"${on}" is covered by ${hit.localName}${hit.id && '#' + hit.id} "${label(hit)}"`)
    if (hit.closest('a[target]')) throw new Error('That link leaves the draft')
    const event = { bubbles: true, cancelable: true, composed: true, view: win, clientX, clientY, pointerId: 1, isPrimary: true, detail: 1 }
    for (const [type, Kind, buttons] of [['pointermove', 'PointerEvent', 0], ['mousemove', 'MouseEvent', 0], ['pointerdown', 'PointerEvent', 1], ['mousedown', 'MouseEvent', 1], ['pointerup', 'PointerEvent', 0], ['mouseup', 'MouseEvent', 0], ['click', 'MouseEvent', 0]]) hit.dispatchEvent(new win[Kind](type, { ...event, buttons }))
    focused.set(win, hit.closest('input, textarea, select, button, [contenteditable], [tabindex]'))
  },
  async type(win, { on, text = '' }) {
    if (on) await DO.click(win, { on })
    const node = focused.get(win)
    if (node?.localName === 'select') {
      node.value = [...node.options].find(option => option.text === text)?.value ?? text
    } else if (node && 'value' in node && node.localName !== 'button') node.value = /^(range|color|date|time|number)$/.test(node.type) ? text : node.value + text
    else if (node?.isContentEditable) node.append(text)
    else { for (const key of text) await DO.key(win, { text: key, ms: 30 }); return }
    for (const type of ['input', 'change']) node.dispatchEvent(new win.Event(type, { bubbles: true }))
  },
  async key(win, { text: key = 'Enter', ms = 50 }) {
    const node = focused.get(win)?.isConnected ? focused.get(win) : win.document.body
    const [code, keyCode] = CODES[key] ?? [/\d/.test(key) ? `Digit${key}` : `Key${key.toUpperCase()}`, key.toUpperCase().charCodeAt(0)]
    const send = (type, repeat = false) => node.dispatchEvent(new win.KeyboardEvent(type, { key, code, keyCode, repeat, bubbles: true, cancelable: true, composed: true }))
    const wanted = send('keydown')
    for (const end = performance.now() + Math.min(ms, 5000); performance.now() < end;) { await sleep(Math.min(50, ms)); if (ms > 400) send('keydown', true) }
    send('keyup')
    if (wanted && key === 'Enter') node.localName === 'input' ? node.form?.requestSubmit() : node.localName === 'button' && node.click()
  },
  async scroll(win, { on, text }) {
    if (on) find(win, on).node?.scrollIntoView({ block: 'center' })
    else win.scrollBy(0, Number(text) || win.innerHeight * .8)
  },
  wait: (win, { ms = 500 }) => sleep(Math.min(ms, 10000)),
}
export const ACTS = Object.keys(DO)

/** Does the steps one by one. Returns what happened, up to the first that failed. */
export async function act(win, steps, signal) {
  const done = []
  for (const step of steps) {
    signal?.throwIfAborted()
    const said = [step.do, step.on, step.text].filter(Boolean).join(' ')
    try { await DO[step.do](win, step); done.push(`${said}: done`) } catch (error) { done.push(`${said}: ${error.message}`); break }
  }
  return done
}

/** The page in words: what can be used, and what it says. */
export function describe({ document: page, innerWidth, innerHeight }) {
  const inView = node => { const [x, y] = middle(node); return x >= 0 && y >= 0 && x <= innerWidth && y <= innerHeight }
  const controls = [...page.querySelectorAll(CONTROLS)].filter(node => visible(node) && inView(node)).slice(0, 60)
    .map(node => `${node.localName}${node.id && '#' + node.id} "${label(node)}" at ${middle(node)}`)
  const words = [...page.body.querySelectorAll('body > :not([aria-hidden=true])')].map(node => node.innerText?.trim()).filter(Boolean).join('\n')
  return `The page is ${innerWidth} by ${innerHeight}. You can use:\n${controls.join('\n') || 'nothing'}\n\nIt says:\n${words.slice(0, 3000)}`
}

/** A data: URL with a picture of what is in view, or null if this browser will not draw it. */
export async function picture(win) {
  const { document: page, innerWidth: width, innerHeight: height } = win
  const frame = () => new Promise(resolve => { win.requestAnimationFrame(resolve); setTimeout(resolve, 500) })
  await frame()
  await frame() // now we come after the page's own drawing, while a WebGL canvas still has its picture
  const root = page.documentElement
  const copy = root.cloneNode(true)
  const [nodes, twins] = [root, copy].map(top => [top, ...top.querySelectorAll('*')])
  const moving = new Set(page.getAnimations().map(({ effect }) => effect?.target))
  nodes.forEach((node, i) => {
    const twin = twins[i]
    const style = win.getComputedStyle(node)
    if (/^(script|style|link|noscript)$/.test(node.localName) || style.display === 'none') return node !== root && twin.remove()
    const { x, y, width, height } = node.getBoundingClientRect()
    let put = twin
    if (node.localName === 'canvas' && node.width && node.height) {
      const still = Object.assign(document.createElement('canvas'), { width: node.width, height: node.height })
      still.getContext('2d').drawImage(node, 0, 0)
      put = document.createElement('img')
      for (const { name, value } of node.attributes) put.setAttribute(name, value)
      put.src = still.toDataURL()
      put.style.width = `${width}px`
      put.style.height = `${height}px`
      twin.replaceWith(put)
    }
    if (node.localName === 'input') twin.setAttribute('value', node.value)
    if (node.localName === 'textarea') twin.textContent = node.value
    if (node.localName === 'option') twin.toggleAttribute('selected', node.selected)
    if (/^(fixed|sticky)$/.test(style.position)) Object.assign(put.style, { position: 'fixed', inset: 'auto', left: `${x}px`, top: `${y}px`, width: `${width}px`, height: `${height}px`, margin: 0, translate: 'none', transform: 'none' })
    else if (moving.has(node)) Object.assign(put.style, { opacity: style.opacity, transform: style.transform, translate: style.translate })
  })
  const rules = [...page.styleSheets, ...page.adoptedStyleSheets ?? []].flatMap(sheet => { try { return [...sheet.cssRules].map(rule => rule.cssText) } catch { return [] } })
  const [body, html] = [page.body, root].map(node => win.getComputedStyle(node))
  const { background } = /rgba\(0, 0, 0, 0\)|transparent/.test(html.backgroundColor) && html.backgroundImage === 'none' ? body : html
  copy.style.cssText += `;background:none;margin-top:${-win.scrollY}px`
  const sheet = document.createElement('style')
  sheet.textContent = `${rules.join('\n')}\nbody { background: none !important }\n* { animation: none !important; transition: none !important }`
  const paper = document.createElement('div')
  paper.style.cssText = `position:relative;overflow:hidden;width:${width}px;height:${height}px;transform:translate(0);background:${background}`
  paper.append(sheet, copy)
  const markup = new XMLSerializer().serializeToString(paper).replace(/[\0-\x08\x0b\x0c\x0e-\x1f]/g, '')
  const image = new Image(width, height)
  image.src = `data:image/svg+xml;charset=utf-8,${encodeURIComponent(`<svg xmlns="http://www.w3.org/2000/svg" width="${width}" height="${height}"><foreignObject width="100%" height="100%">${markup}</foreignObject></svg>`)}`
  try {
    await image.decode()
    const canvas = Object.assign(document.createElement('canvas'), { width, height })
    const pen = canvas.getContext('2d')
    pen.fillStyle = 'white'
    pen.fillRect(0, 0, width, height)
    pen.drawImage(image, 0, 0)
    return canvas.toDataURL('image/jpeg', .8)
  } catch { return null }
}
