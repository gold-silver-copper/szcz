import * as store from './store.js'
import { guessProvider, PROVIDERS } from './accounts.js'

export function h(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.flat().filter(child => child != null && child !== false && child !== 0))
  return node
}

function dialog(title, ...children) {
  document.querySelector('dialog')?.close()
  const box = h('dialog', { onclose: () => { box.remove(); document.querySelector('#stage iframe:not(.waiting)')?.contentDocument.querySelector('textarea')?.focus({ preventScroll: true }) } },
    h('h2', { textContent: title }), ...children,
    h('form', { method: 'dialog' }, h('button', { textContent: 'Close' })))
  document.body.append(box)
  box.showModal()
  return box
}

let toastTimer
export function toast(message) {
  const box = document.getElementById('toast')
  box.textContent = message
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { box.textContent = '' }, 9000)
}

export function signInPanel(accounts, message = '') {
  const status = accounts.status()
  const error = h('p', { role: 'alert', textContent: message })
  const attempt = async work => {
    error.textContent = ''
    box.inert = true
    try { await work(); box.close() } catch (problem) { error.textContent = problem.message; box.scrollTop = 0 }
    box.inert = false
  }

  const known = accounts.chatgpt()
  const chatgpt = known
    ? [...known.map(({ id, email }) => [`./auth/login?account=${encodeURIComponent(id)}`, `Continue with ChatGPT as ${email || 'your account'}`]),
       ['./auth/login', known.length ? 'Another ChatGPT account' : 'Continue with ChatGPT']].map(([href, textContent]) => h('p', {}, h('a', { href, textContent })))
    : [h('p', {}, 'OpenAI only lets apps on your own computer use a ChatGPT plan. With ', h('a', { href: 'https://nodejs.org', target: '_blank', rel: 'noopener', textContent: 'Node.js' }), ' installed, run this and szcz opens with a one-click sign-in:'),
       h('pre', { textContent: 'npx github:gold-silver-copper/szcz' })]

  // What is connected already, to switch between without signing in again.
  const connected = [
    ...accounts.hasPlan() ? [{ label: 'ChatGPT plan', active: status.provider === 'chatgpt', use: () => accounts.use('chatgpt'), end: ['Sign out', async () => {
      if (!await accounts.signOutChatGPT()) toast('Signed out here, but OpenAI did not confirm it. You can disconnect szcz in ChatGPT settings.')
    }] }] : [],
    ...accounts.saved().map(({ name, label, active }) => ({ label, active, use: () => accounts.use(name), end: ['Remove', () => accounts.forget(name)] })),
  ].map(({ label, active, use, end: [word, end] }) => h('li', {}, h('b', { textContent: label }), ' ',
    active ? 'in use' : h('button', { type: 'button', textContent: 'Use', ariaLabel: `Use ${label}`, onclick: () => { use(); box.close() } }), ' ',
    h('button', { type: 'button', textContent: word, ariaLabel: `${word} ${label}`, onclick: async () => { box.close(); await end() } })))

  const taken = accounts.saved().map(({ name }) => name)
  const provider = h('select', { id: 'provider' }, Object.entries(PROVIDERS).filter(([, { keys }]) => keys).map(([name, { label }]) => new Option(label, name)))
  const key = h('input', { id: 'key', className: 'secret', autocomplete: 'off', spellcheck: false, required: true })
  const getKey = h('a', { target: '_blank', rel: 'noopener' })
  const connect = h('button', {})
  const showProvider = () => {
    const { label, keys } = PROVIDERS[provider.value]
    getKey.href = keys
    getKey.textContent = `Get a key from ${label}`
    connect.textContent = `Connect ${label}`
  }
  provider.value = [...provider.options].find(({ value }) => !taken.includes(value))?.value ?? provider.value
  provider.onchange = showProvider
  key.oninput = () => { provider.value = guessProvider(key.value.trim()) ?? provider.value; showProvider() }
  showProvider()
  const base = h('input', { id: 'base', type: 'url', placeholder: 'http://localhost:11434/v1', required: true })
  const baseKey = h('input', { id: 'base-key', className: 'secret', placeholder: 'if it needs one', autocomplete: 'off' })

  const box = dialog('What powers szcz',
    error,
    connected.length && h('ul', { id: 'connected' }, connected),
    h('section', {}, h('h3', { textContent: 'ChatGPT Plus or Pro' }), h('p', { textContent: 'Uses the plan you already pay for. No API key.' }), chatgpt),
    h('section', {}, h('h3', { textContent: 'API key' }),
      h('form', { onsubmit: event => {
        event.preventDefault()
        const { label } = PROVIDERS[provider.value]
        connect.textContent = `Asking ${label}…`
        attempt(async () => {
          await accounts.useKey(provider.value, key.value.trim())
          toast(`Connected to ${label}.`)
        }).finally(showProvider)
      } },
        h('p', {}, h('label', {}, 'Provider: ', provider), ' ', getKey),
        h('p', {}, h('label', {}, 'Key: ', key), ' ', connect)),
      h('p', { textContent: 'Gemini has a free tier. Claude and Gemini subscriptions can’t be used by other apps, so those need a key. Keys are saved in this browser, and the agent runs code in this page, so use one with a spending limit.' })),
    h('section', {}, h('h3', { textContent: 'Everything else' }),
      h('p', {}, h('button', { type: 'button', textContent: 'Sign in with OpenRouter', onclick: () => accounts.startOpenRouter() }), ' One account for hundreds of models, some of them free.'),
      h('details', {}, h('summary', { textContent: 'Ollama, llama.cpp or another endpoint' }),
        h('form', { onsubmit: event => {
          event.preventDefault()
          attempt(() => accounts.useKey('custom', baseKey.value.trim(), base.value.trim().replace(/\/+$/, '')))
        } }, h('p', {}, h('label', {}, 'Address: ', base)), h('p', {}, h('label', {}, 'Key: ', baseKey)), h('button', { textContent: 'Connect' })))))
}

export function welcome() {
  const box = dialog('You’re using your ChatGPT plan',
    h('p', {}, 'Requests in szcz count towards your ChatGPT plan. You can set a limit in ', h('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener', textContent: 'ChatGPT settings' }), '.'),
    h('button', { type: 'button', textContent: 'Got it', onclick: () => box.close() }))
}

const toBase64 = async blob => {
  const bytes = new Uint8Array(await blob.arrayBuffer())
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text)
}

export async function encodeTree(tree) {
  const files = await Promise.all([...tree].map(async ([path, content]) => [path, typeof content === 'string' ? content : { type: content.type, base64: await toBase64(content) }]))
  return { szcz: 1, files: Object.fromEntries(files) }
}

export function decodeTree(data) {
  if (data?.szcz !== 1 || typeof data.files?.['app/index.html'] !== 'string') throw new Error('That is not an szcz export.')
  return new Map(Object.entries(data.files).map(([path, content]) => [store.normalise(path),
    typeof content === 'string' ? content : new Blob([Uint8Array.from(atob(content.base64), c => c.charCodeAt(0))], { type: content.type })]))
}

export async function versionsPanel({ boot, install, latestSeed }, message) {
  const error = h('p', { role: 'alert', textContent: message ?? '' })
  const attempt = async work => { try { await work(); box.close() } catch (problem) { error.textContent = problem.message } }
  const file = h('input', { type: 'file', accept: '.json', hidden: true, onchange: () => attempt(async () => {
    const tree = decodeTree(JSON.parse(await file.files[0].text()))
    if (!confirm('This agent’s code will run in your browser and can use your signed-in account. Only import from someone you trust. Import it?')) return
    await install(`Imported ${file.files[0].name}`, tree)
  }) })
  const list = (await store.versions()).map(version => h('li', {},
    h('b', { textContent: version.label }), ' ', h('time', { textContent: new Date(version.time).toLocaleString() }), ' ',
    version.current ? '(running)' : h('button', { type: 'button', textContent: 'Restore', onclick: () => attempt(async () => { await store.restore(version.id); await boot() }) })))
  const box = dialog('Versions',
    h('p', { textContent: 'Every change the agent makes to itself is a version. This panel is outside its reach.' }),
    error, h('ol', {}, list),
    h('div', {},
      ' ', h('button', { type: 'button', textContent: 'Export', onclick: () => attempt(async () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(await encodeTree(await store.tree('live')), null, 1)], { type: 'application/json' }))
        h('a', { href: url, download: 'szcz.json' }).click()
        setTimeout(() => URL.revokeObjectURL(url), 10000)
      }) }),
      ' ', h('button', { type: 'button', textContent: 'Import', onclick: () => file.click() }), file,
      ' ', h('button', { type: 'button', textContent: 'Reset to original', onclick: () => attempt(async () => { await store.plant('Reset to original', await latestSeed()); await boot() }) }),
      ' ', h('a', { href: '?safe', textContent: 'Safe mode' })))
}
