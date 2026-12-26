import * as store from './store.js'
import { address, creatures, here } from './creatures.js'
import { guessProvider, PROVIDERS } from './accounts.js'

const PLAN_SETTINGS = 'https://chatgpt.com/settings/usage'

function h(tag, props = {}, ...children) {
  const node = Object.assign(document.createElement(tag), props)
  node.append(...children)
  return node
}
const link = (href, textContent) => h('a', { href, textContent, target: '_blank', rel: 'noopener' })
const button = (textContent, onclick, props) => h('button', { type: 'button', textContent, onclick, ...props })

export function focusAgent() {
  const frame = document.querySelector('#stage iframe:not(.waiting)')
  const page = frame?.contentDocument
  frame?.contentWindow.focus() // so that keys reach a page that shows no text box
  const box = page?.querySelector('[autofocus]') ?? page?.querySelector('textarea, input:not([type=hidden]), [contenteditable]')
  box?.focus({ preventScroll: true })
}

/** `attempt` runs something and closes the dialog, or shows what went wrong. */
function dialog(title, message, build) {
  document.querySelector('dialog')?.close()
  const error = h('p', { role: 'alert', textContent: message })
  const box = h('dialog', { onclose: () => { box.remove(); focusAgent() } })
  const attempt = async work => {
    error.textContent = ''
    box.inert = true
    try { await work(); box.close() } catch (problem) { error.textContent = problem.message; box.scrollTop = 0 }
    box.inert = false
  }
  box.append(h('h2', { textContent: title }), error, ...build(attempt), h('form', { method: 'dialog' }, h('button', { textContent: 'Close' })))
  document.body.append(box)
  box.showModal()
}

let toastTimer
export function toast(message) {
  const box = document.getElementById('toast')
  box.textContent = message
  clearTimeout(toastTimer)
  toastTimer = setTimeout(() => { box.textContent = '' }, 9000)
}

export const signInPanel = (accounts, message = '') => dialog('What powers szcz', message, attempt => {
  const connected = accounts.connected()
  const plans = accounts.chatgpt()

  const provider = h('select', { id: 'provider' }, ...Object.entries(PROVIDERS).filter(([, { keys }]) => keys).map(([name, { label }]) => new Option(label, name)))
  provider.value = [...provider.options].find(({ value }) => !connected.includes(value))?.value ?? provider.value
  const key = h('input', { id: 'key', className: 'secret', autocomplete: 'off', spellcheck: false, required: true })
  const getKey = link()
  const connect = h('button')
  const showProvider = () => {
    const { label, keys } = PROVIDERS[provider.value]
    getKey.href = keys
    getKey.textContent = `Get a key from ${label}`
    connect.textContent = `Connect ${label}`
  }
  provider.onchange = showProvider
  key.oninput = () => { provider.value = guessProvider(key.value.trim()) ?? provider.value; showProvider() }
  showProvider()
  const base = h('input', { id: 'base', type: 'url', placeholder: 'http://localhost:11434/v1', required: true })
  const baseKey = h('input', { id: 'base-key', className: 'secret', placeholder: 'if it needs one', autocomplete: 'off' })
  const form = (work, ...children) => h('form', { onsubmit: event => { event.preventDefault(); work() } }, ...children)

  return [
    h('ul', {}, ...connected.map(name => {
      const { label } = PROVIDERS[name]
      const end = name === 'chatgpt' ? 'Sign out' : 'Remove'
      return h('li', {}, h('b', { textContent: label }), ' ',
        name === accounts.status().provider ? 'in use' : button('Use', () => attempt(() => accounts.use(name)), { ariaLabel: `Use ${label}` }), ' ',
        button(end, () => attempt(async () => {
          if (!await accounts.disconnect(name)) toast('Signed out here, but OpenAI did not confirm it. You can disconnect szcz in ChatGPT settings.')
        }), { ariaLabel: `${end} ${label}` }))
    })),
    h('h3', { textContent: 'ChatGPT Plus or Pro' }),
    h('p', { textContent: 'Uses the plan you already pay for. No API key.' }),
    ...plans
      ? [...plans.map(({ id, email }) => [`?account=${encodeURIComponent(id)}`, `Continue with ChatGPT as ${email || 'your account'}`]), ['', plans.length ? 'Another ChatGPT account' : 'Continue with ChatGPT']]
        .map(([query, textContent]) => h('p', {}, h('a', { href: './auth/login' + query, textContent })))
      : [h('p', {}, 'OpenAI only lets apps on your own computer use a ChatGPT plan. With ', link('https://nodejs.org', 'Node.js'), ' installed, run this and szcz opens with a one-click sign-in:'),
         h('pre', { textContent: 'npx github:gold-silver-copper/szcz' })],
    h('h3', { textContent: 'API key' }),
    form(() => {
      const { label } = PROVIDERS[provider.value]
      connect.textContent = `Asking ${label}…`
      attempt(async () => {
        await accounts.useKey(provider.value, key.value.trim())
        toast(`Connected to ${label}.`)
      }).finally(showProvider)
    },
      h('p', {}, h('label', {}, 'Provider: ', provider), ' ', getKey),
      h('p', {}, h('label', {}, 'Key: ', key), ' ', connect)),
    h('p', { textContent: 'Gemini has a free tier. Claude and Gemini subscriptions can’t be used by other apps, so those need a key. Keys are saved in this browser, and the agent runs code in this page, so use one with a spending limit.' }),
    h('h3', { textContent: 'Everything else' }),
    h('p', {}, button('Sign in with OpenRouter', accounts.startOpenRouter), ' One account for hundreds of models, some of them free.'),
    h('details', {}, h('summary', { textContent: 'Ollama, llama.cpp or another endpoint' }),
      form(() => attempt(() => accounts.useKey('custom', baseKey.value.trim(), base.value.trim().replace(/\/+$/, ''))),
        h('p', {}, h('label', {}, 'Address: ', base)), h('p', {}, h('label', {}, 'Key: ', baseKey)), h('button', { textContent: 'Connect' }))),
  ]
})

export const welcome = () => dialog('You’re using your ChatGPT plan', '', attempt => [
  h('p', {}, 'Requests in szcz count towards your ChatGPT plan. You can set a limit in ', link(PLAN_SETTINGS, 'ChatGPT settings'), '.'),
  button('Got it', () => attempt(() => {})),
])

export const creaturesPanel = ({ rename, split, link: egg, remove }) => dialog('Creatures', '', attempt => {
  const reopen = () => creaturesPanel({ rename, split, link: egg, remove })
  return [
    h('p', { textContent: 'Each is a szcz of its own, with its own body, chats and versions.' }),
    h('ul', {}, ...creatures().map(({ id, name }) => h('li', {}, id === here ? h('b', { textContent: name }) : h('a', { href: address(id), textContent: name }), ' ',
      ...id === here
        ? ['(this one) ', button('Rename', () => { const next = prompt('Its name', name)?.trim(); if (next) { rename(id, next); reopen() } })]
        : [button('Release', () => { if (confirm(`Delete ${name}, with its chats and versions? This cannot be undone.`)) attempt(async () => { await remove(id); setTimeout(reopen) }) }, { ariaLabel: `Release ${name}` })]))),
    h('p', {}, button('Split in two', () => attempt(split)), ' A copy that goes its own way. Chats stay here.'),
    h('p', {}, button('Copy as a link', () => attempt(async () => {
      const url = await egg()
      await navigator.clipboard.writeText(url)
      toast(url.length > 30000 ? 'Copied. It is a very long link, so some apps may cut it off; Versions has Export.' : 'Copied. Whoever opens the link gets their own copy, without your chats or keys.')
    })), ' To send it to someone.'),
  ]
})

async function exportLive() {
  const files = Object.fromEntries(await store.tree('live'))
  const url = URL.createObjectURL(new Blob([JSON.stringify({ szcz: 1, files }, null, 1)], { type: 'application/json' }))
  h('a', { href: url, download: 'szcz.json' }).click()
  setTimeout(() => URL.revokeObjectURL(url), 10000)
}

function readExport({ szcz, files }) {
  if (szcz !== 1 || !files?.['app/index.html'] || !Object.values(files).every(text => typeof text === 'string')) throw new Error('That is not an szcz export.')
  return new Map(Object.entries(files).map(([path, text]) => [store.normalise(path), text]))
}

export async function versionsPanel({ restore, reset, install, erase }, message = '') {
  const versions = await store.versions().catch(() => []) // this panel has to open whatever happened to them
  dialog('Versions', message, attempt => {
    const file = h('input', { type: 'file', accept: '.json', hidden: true, onchange: () => attempt(async () => {
      const tree = readExport(JSON.parse(await file.files[0].text()))
      if (confirm('This agent’s code will run in your browser and can use your signed-in account. Only import from someone you trust. Import it?')) await install(`Imported ${file.files[0].name}`, tree)
    }) })
    return [
      h('p', { textContent: 'Every change the agent makes to itself is a version.' }),
      h('ol', {}, ...versions.map(({ id, label, time, current }) => h('li', {}, h('b', { textContent: label }), ' ', h('time', { textContent: new Date(time).toLocaleString() }), ' ',
        current ? '(current)' : button('Restore', () => attempt(() => restore(id)))))),
      h('p', {}, button('Export', () => attempt(exportLive)), ' ', button('Import', () => file.click()), file, ' ',
        button('Reset to original', () => attempt(reset)), ' ',
        button('Erase everything', () => { if (confirm('Delete all chats, versions and saved keys from this browser?')) attempt(erase) })),
    ]
  })
}
