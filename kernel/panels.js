import * as siwc from './siwc.js'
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

const callbacks = new BroadcastChannel('szcz-auth')

export async function signInPanel(accounts) {
  const status = accounts.status()
  const local = location.hostname === '127.0.0.1' && location.pathname === '/'
  const redirectUri = `http://127.0.0.1:${local ? location.port || 80 : 1455}/auth/callback`
  const error = h('p', { className: 'error', role: 'alert' })
  let attempts = []

  const attempt = async work => {
    error.textContent = ''
    box.toggleAttribute('data-busy', true)
    try { await work(); box.close() } catch (problem) { error.textContent = problem.message; box.scrollTop = 0; await prepare() }
    box.toggleAttribute('data-busy', false)
  }
  const complete = text => {
    const pending = attempts.find(candidate => siwc.matches(candidate, text)) ?? attempts[0]
    return attempt(async () => {
      const { isNew } = await accounts.finishChatGPT(pending, text)
      if (isNew) queueMicrotask(welcome)
    })
  }

  // Real links, prepared in advance: no popup blocker gets in the way.
  const links = h('div', { className: 'stack' })
  const prepare = async () => {
    const saved = accounts.registrations()
    attempts = await Promise.all([...saved, null].map(registration => siwc.begin({ registration, hostId: accounts.hostId(), redirectUri })))
    links.replaceChildren(...attempts.map(({ url, registration }) => h('a', {
      className: registration || !saved.length ? 'button chatgpt' : 'button', href: url, target: '_blank', rel: 'noopener',
      textContent: registration ? `Continue with ChatGPT as ${registration.email || 'your account'}` : saved.length ? 'Another ChatGPT account' : 'Continue with ChatGPT',
      onclick: () => { step.hidden = false; if (!local) setTimeout(() => address.focus()) },
    })))
  }

  const address = h('input', { id: 'callback', placeholder: 'http://127.0.0.1:1455/auth/callback?code=…', autocomplete: 'off', spellcheck: false })
  address.oninput = () => { if (/[?&]state=/.test(address.value)) { const text = address.value; address.value = ''; complete(text) } }
  const step = h('div', { className: 'step', hidden: true }, local
    ? h('p', { textContent: 'Approve access in the other tab. This one finishes by itself.' })
    : [
        h('p', {}, h('b', { textContent: 'Approve access, then bring the address back. ' }), 'The other tab will end on a page that says it can’t connect. That is expected. Copy the whole address from its address bar and paste it here.'),
        h('label', { htmlFor: 'callback', textContent: 'Address from the other tab' }), address,
      ])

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
    h('section', {}, h('h3', { textContent: 'ChatGPT Plus or Pro' }), h('p', { textContent: 'Uses the plan you already pay for. No API key.' }), links, step),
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
    h('p', { className: 'fine', textContent: 'ChatGPT tokens stay in memory and end when you close the tab. API keys are saved in this browser. The agent runs code in this page, so use a key with a spending limit.' }))

  const onCallback = event => { if (attempts.some(candidate => siwc.matches(candidate, event.data))) complete(event.data) }
  callbacks.addEventListener('message', onCallback)
  box.addEventListener('close', () => callbacks.removeEventListener('message', onCallback))
  await prepare()
}

function welcome() {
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
