import * as siwc from './siwc.js'

export const PROVIDERS = {
  chatgpt: { label: 'ChatGPT plan', wire: 'responses', base: siwc.RESOURCE },
  openai: { label: 'OpenAI key', wire: 'responses', base: 'https://api.openai.com/v1' },
  anthropic: { label: 'Claude key', wire: 'messages', base: 'https://api.anthropic.com/v1' },
  gemini: { label: 'Gemini key', wire: 'chat', base: 'https://generativelanguage.googleapis.com/v1beta/openai' },
  openrouter: { label: 'OpenRouter', wire: 'chat', base: 'https://openrouter.ai/api/v1' },
  custom: { label: 'Custom endpoint', wire: 'chat' },
}

export function guessProvider(key) {
  if (key.startsWith('sk-ant-')) return 'anthropic'
  if (key.startsWith('sk-or-')) return 'openrouter'
  if (key.startsWith('sk-')) return 'openai'
  if (/^(AIza|AQ\.)/.test(key)) return 'gemini'
  return null
}

const ENDPOINT = { responses: '/responses', chat: '/chat/completions', messages: '/messages' }
const REFRESH_EARLY = 5 * 60 * 1000

const read = (name, fallback) => { try { return JSON.parse(localStorage.getItem('szcz.' + name)) ?? fallback } catch { return fallback } }
const write = (name, value) => localStorage.setItem('szcz.' + name, JSON.stringify(value))

export async function createAccounts(onChange) {
  const send = fetch.bind(window) // before any agent code runs
  let session = await takeStash()
  let refreshing = null
  let modelCache = null
  if (read('active') === 'chatgpt' && !session) write('active', null)

  addEventListener('pagehide', () => { if (session) navigator.serviceWorker.controller?.postMessage({ type: 'stash', value: session }) })
  addEventListener('pageshow', event => { if (event.persisted) takeStash() })

  const provider = () => read('active')
  const changed = () => { modelCache = null; onChange() }
  const credential = () => provider() === 'chatgpt' ? session : read('keys', {})[provider()]

  function status() {
    const name = provider()
    const found = name && credential()
    if (!found) return { signedIn: false }
    return {
      signedIn: true, provider: name, wire: PROVIDERS[name].wire, model: read('models', {})[name] ?? null,
      label: name === 'chatgpt' ? 'Using ChatGPT plan' : PROVIDERS[name].label,
      id: `${name}:${found.clientId ?? found.id}`,
    }
  }

  async function fresh(force = false) {
    if (!force && session.expiresAt - Date.now() > REFRESH_EARLY) return
    refreshing ??= (async () => {
      const before = session
      try {
        const next = await siwc.refresh(before, send)
        if (session === before) session = next
      } catch (error) {
        if (siwc.isDead(error) && session === before) { session = null; write('active', null); changed() }
        throw error
      } finally { refreshing = null }
    })()
    return refreshing
  }

  async function headers() {
    const name = provider()
    if (name === 'chatgpt') {
      await fresh()
      return { authorization: `Bearer ${session.accessToken}` }
    }
    const { key } = credential()
    if (name === 'anthropic') return { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
    return key ? { authorization: `Bearer ${key}` } : {}
  }

  async function call(path, init = {}) {
    if (!status().signedIn) throw new Error('Not signed in')
    const base = credential().base ?? PROVIDERS[provider()].base
    const attempt = async () => send(base + path, { ...init, headers: { ...init.headers, ...await headers() } })
    const response = await attempt()
    if (response.status !== 401 || provider() !== 'chatgpt') return response
    await fresh(true)
    return attempt()
  }

  async function models() {
    if (!status().signedIn) return { models: [], selected: null }
    const name = provider()
    modelCache ??= call('/models' + (name === 'anthropic' ? '?limit=100' : '')).then(async response => {
      const body = await response.json().catch(() => ({}))
      if (!response.ok) throw new Error(body.error?.message ?? body.detail ?? `The model list failed (${response.status})`)
      return listModels(name, body)
    })
    const pending = modelCache
    let list
    try { list = await pending } catch (error) { if (modelCache === pending) modelCache = null; throw error }
    const saved = read('models', {})[name]
    return { models: list, selected: list.some(model => model.id === saved) ? saved : pickModel(name, list) }
  }

  return {
    status, models,
    selectModel(id) { write('models', { ...read('models', {}), [provider()]: id }) },
    /** Sends a model request with the credentials added. The agent never needs to see them. */
    request: (body, signal) => call(ENDPOINT[status().wire], { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal }),
    async useKey(name, key, base) {
      const before = [read('keys', {}), provider()]
      write('keys', { ...before[0], [name]: { key, base, id: crypto.randomUUID() } })
      write('active', name)
      modelCache = null
      try {
        if (name === 'openrouter') { // its model list is public, so it proves nothing
          const response = await call('/key')
          if (!response.ok) throw new Error('OpenRouter did not accept that key')
        }
        await models()
      } catch (error) {
        write('keys', before[0]); write('active', before[1]); modelCache = null
        throw error
      }
      changed()
    },
    registrations: () => read('chatgpt', []),
    hostId() {
      if (!read('host')) write('host', `urn:uuid:${crypto.randomUUID()}`)
      return read('host')
    },
    async finishChatGPT(pending, text) {
      const result = await siwc.finish(pending, text, send)
      const others = read('chatgpt', []).filter(old => old.clientId !== result.registration.clientId)
      const isNew = others.length === read('chatgpt', []).length
      write('chatgpt', [result.registration, ...others])
      if (!result.planUse) throw new Error('You are signed in, but did not allow szcz to use your ChatGPT plan. Try again and allow plan usage, or use an API key.')
      if (session) siwc.revoke(session, send)
      session = result.session
      write('active', 'chatgpt')
      changed()
      return { isNew }
    },
    /** Whether the sign-out also reached the provider. */
    async signOut() {
      const name = provider()
      let confirmed = true
      if (name === 'chatgpt') {
        const old = session
        session = null
        write('active', null)
        changed()
        confirmed = await siwc.revoke(old, send)
      } else {
        const { [name]: _, ...keys } = read('keys', {})
        write('keys', keys)
        write('active', null)
        changed()
      }
      return confirmed
    },
    async startOpenRouter() {
      const verifier = siwc.random()
      sessionStorage.setItem('szcz.openrouter', verifier)
      const query = new URLSearchParams({ callback_url: location.origin + location.pathname, code_challenge: await siwc.challenge(verifier), code_challenge_method: 'S256' })
      location.href = `https://openrouter.ai/auth?${query}`
    },
    /** Completes a return from OpenRouter, if this page load is one. */
    async finishOpenRouter() {
      const code = new URLSearchParams(location.search).get('code')
      const verifier = sessionStorage.getItem('szcz.openrouter')
      if (!code || !verifier) return
      sessionStorage.removeItem('szcz.openrouter')
      history.replaceState(null, '', location.pathname)
      const response = await send('https://openrouter.ai/api/v1/auth/keys', {
        method: 'POST', headers: { 'content-type': 'application/json' },
        body: JSON.stringify({ code, code_verifier: verifier, code_challenge_method: 'S256' }),
      })
      const body = await response.json().catch(() => ({}))
      if (!body.key) throw new Error('OpenRouter did not finish the sign-in. Try again.')
      await this.useKey('openrouter', body.key)
    },
  }
}

export function listModels(provider, body) {
  if (provider === 'chatgpt') return (body.models ?? []).filter(model => model.visibility === 'list').map(model => ({ id: model.slug, label: model.display_name }))
  const data = body.data ?? []
  const plain = list => list.map(model => ({ id: model.id, label: model.display_name ?? model.name ?? model.id }))
  if (provider === 'openai') {
    return plain(data.filter(({ id }) => /^(gpt-|o\d)/.test(id) && !/audio|realtime|image|transcribe|tts|search|instruct|live/.test(id)).sort((a, b) => b.created - a.created))
  }
  if (provider === 'gemini') {
    return data.map(({ id }) => id.replace('models/', '')).filter(id => id.startsWith('gemini') && !/image|tts|embedding|live|audio/.test(id)).map(id => ({ id, label: id }))
  }
  if (provider === 'openrouter') {
    const routers = ['openrouter/auto', 'openrouter/free']
    return [
      { id: routers[0], label: 'Auto (picks a model, uses credits)' },
      { id: routers[1], label: 'Free models only' },
      ...plain(data.filter(model => !routers.includes(model.id) && model.supported_parameters?.includes('tools'))),
    ]
  }
  return plain(data)
}

export function pickModel(provider, list) {
  const find = pattern => list.find(model => pattern.test(model.id))?.id
  const preferred = { gemini: () => find(/^gemini-flash-latest$/) ?? find(/flash/), anthropic: () => find(/sonnet/) }[provider]?.()
  return preferred ?? list[0]?.id ?? null
}

function takeStash() {
  const worker = navigator.serviceWorker?.controller
  if (!worker) return Promise.resolve(null)
  return new Promise(resolve => {
    const { port1, port2 } = new MessageChannel()
    port1.onmessage = event => resolve(event.data)
    worker.postMessage({ type: 'take' }, [port2])
    setTimeout(() => resolve(null), 1500)
  })
}
