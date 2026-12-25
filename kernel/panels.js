import * as store from './store.js'
import { guessProvider } from './accounts.js'

export function h(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children.flat().filter(child => child != null && child !== false))
  return node
}

function dialog(title, ...children) {
  document.querySelector('dialog')?.close()
  const box = h('dialog', { onclose: () => box.remove() },
    h('header', {}, h('h2', { textContent: title }), h('button', { type: 'button', className: 'quiet', textContent: 'Close', onclick: () => box.close() })),
    ...children)
  document.body.append(box)
  box.showModal()
  return box
}

let toastTimer
export function toast(message) {
  const box = document.getElementById('toast')
  box.textContent = message
  box.hidden = false
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { box.hidden = true }, 9000)
}

export function signInPanel(accounts, message = '') {
  const status = accounts.status()
  const error = h('p', { className: 'error', role: 'alert', textContent: message })
  const attempt = async work => {
    error.textContent = ''
    box.toggleAttribute('data-busy', true)
    try { await work(); box.close() } catch (problem) { error.textContent = problem.message; box.scrollTop = 0 }
    box.toggleAttribute('data-busy', false)
  }

  const known = accounts.chatgpt()
  const chatgpt = known
    ? h('div', { className: 'stack' },
        known.map(({ id, email }) => h('a', { className: 'button chatgpt', href: `./auth/login?account=${encodeURIComponent(id)}`, textContent: `Continue with ChatGPT as ${email || 'your account'}` })),
        h('a', { className: known.length ? 'button' : 'button chatgpt', href: './auth/login', textContent: known.length ? 'Another ChatGPT account' : 'Continue with ChatGPT' }))
    : h('div', { className: 'step' },
        h('p', {}, 'OpenAI only lets apps on your own computer use a ChatGPT plan. With ', h('a', { href: 'https://nodejs.org', target: '_blank', rel: 'noopener', textContent: 'Node.js' }), ' installed, run this and szcz opens with a one-click sign-in:'),
        h('code', { textContent: 'npx github:gold-silver-copper/szcz' }))

  const key = h('input', { type: 'password', id: 'key', placeholder: 'Paste an API key', autocomplete: 'off', required: true })
  const base = h('input', { id: 'base', type: 'url', placeholder: 'http://localhost:11434/v1', required: true })
  const baseKey = h('input', { id: 'base-key', type: 'password', placeholder: 'Key, if it needs one', autocomplete: 'off' })

  const box = dialog(status.signedIn ? status.label : 'Pick what powers szcz',
    error,
    status.signedIn && h('div', { className: 'row' }, h('button', {
      type: 'button', textContent: 'Sign out',
      onclick: async () => {
        box.close()
        if (!await accounts.signOut()) toast('Signed out here, but OpenAI did not confirm it. You can disconnect szcz in ChatGPT settings.')
      },
    })),
    h('section', {}, h('h3', { textContent: 'ChatGPT Plus or Pro' }), h('p', { textContent: 'Uses the plan you already pay for. No API key.' }), chatgpt),
    h('section', {}, h('h3', { textContent: 'Gemini, Claude or OpenAI key' }),
      h('p', {}, 'Google gives out ', h('a', { href: 'https://aistudio.google.com/apikey', target: '_blank', rel: 'noopener', textContent: 'Gemini keys' }), ' with a free tier. Claude and Gemini subscriptions can’t be used by other apps, so those need a key.'),
      h('form', { className: 'row', onsubmit: event => {
        event.preventDefault()
        const value = key.value.trim()
        attempt(async () => {
          const provider = guessProvider(value)
          if (!provider) throw new Error('That does not look like a Gemini, Claude, OpenAI or OpenRouter key.')
          await accounts.useKey(provider, value)
        })
      } }, key, h('button', { textContent: 'Use key' }))),
    h('section', {}, h('h3', { textContent: 'Everything else' }),
      h('button', { type: 'button', textContent: 'Sign in with OpenRouter', onclick: () => accounts.startOpenRouter() }),
      h('details', {}, h('summary', { textContent: 'Ollama, llama.cpp or another endpoint' }),
        h('form', { className: 'stack', onsubmit: event => {
          event.preventDefault()
          attempt(() => accounts.useKey('custom', baseKey.value.trim(), base.value.trim().replace(/\/+$/, '')))
        } }, base, baseKey, h('button', { textContent: 'Connect' })))),
    h('p', { className: 'fine', textContent: 'API keys are saved in this browser. The agent runs code in this page, so use a key with a spending limit.' }))
}

export function welcome() {
  const box = dialog('You’re using your ChatGPT plan',
    h('p', {}, 'Requests in szcz count towards your ChatGPT plan. You can set a limit in ', h('a', { href: 'https://chatgpt.com/settings/usage', target: '_blank', rel: 'noopener', textContent: 'ChatGPT settings' }), '.'),
    h('button', { type: 'button', className: 'primary', textContent: 'Got it', onclick: () => box.close() }))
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
  const error = h('p', { className: 'error', role: 'alert', textContent: message ?? '' })
  const attempt = async work => { try { await work(); box.close() } catch (problem) { error.textContent = problem.message } }
  const file = h('input', { type: 'file', accept: '.json', hidden: true, onchange: () => attempt(async () => {
    const tree = decodeTree(JSON.parse(await file.files[0].text()))
    if (!confirm('This agent’s code will run in your browser and can use your signed-in account. Only import from someone you trust. Import it?')) return
    await install(`Imported ${file.files[0].name}`, tree)
  }) })
  const list = (await store.versions()).map(version => h('li', {},
    h('div', {}, h('b', { textContent: version.label }), h('time', { textContent: new Date(version.time).toLocaleString() })),
    version.current ? h('span', { className: 'fine', textContent: 'Running' }) : h('button', { type: 'button', textContent: 'Restore', onclick: () => attempt(async () => { await store.restore(version.id); await boot() }) })))
  const box = dialog('Versions',
    h('p', { textContent: 'Every change the agent makes to itself is a version. This panel is outside its reach.' }),
    error, h('ol', { className: 'versions' }, list),
    h('div', { className: 'row' },
      h('button', { type: 'button', textContent: 'Export', onclick: () => attempt(async () => {
        const url = URL.createObjectURL(new Blob([JSON.stringify(await encodeTree(await store.tree('live')), null, 1)], { type: 'application/json' }))
        h('a', { href: url, download: 'szcz.json' }).click()
        setTimeout(() => URL.revokeObjectURL(url), 10000)
      }) }),
      h('button', { type: 'button', textContent: 'Import', onclick: () => file.click() }), file,
      h('button', { type: 'button', textContent: 'Reset to original', onclick: () => attempt(async () => { await store.plant('Reset to original', await latestSeed()); await boot() }) }),
      h('a', { className: 'button', href: '?safe', textContent: 'Safe mode' })))
}
