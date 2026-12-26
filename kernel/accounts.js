import * as siwc from './siwc.js'

export const PROVIDERS = {
  chatgpt: { label: 'ChatGPT plan', wire: 'responses', base: './local/openai' },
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
const LOCAL = { 'x-szcz': '1' }

const read = (name, fallback) => { try { return JSON.parse(localStorage.getItem('szcz.' + name)) ?? fallback } catch { return fallback } }
const write = (name, value) => localStorage.setItem('szcz.' + name, JSON.stringify(value))

export async function createAccounts(onChange) {
  const send = fetch.bind(window) // before any agent code runs
  let modelCache = null
  // What szcz.js says about ChatGPT, or null on a hosted page, which cannot use a plan.
  let local = null
  async function askLocal() {
    if (location.hostname !== '127.0.0.1') return
    const response = await send('./local/status', { headers: LOCAL }).catch(() => null)
    local = response?.ok ? await response.json() : null
  }
  await askLocal()
  const event = local?.event
  if (event && event.kind !== 'error') write('active', 'chatgpt')
  if (read('active') === 'chatgpt' && !local?.signedIn) write('active', null)
  if (!read('active') && local?.signedIn) write('active', 'chatgpt')

  const provider = () => read('active')
  const changed = () => { modelCache = null; onChange() }
  const credential = () => provider() === 'chatgpt' ? (local?.signedIn ? local : null) : read('keys', {})[provider()]

  function status() {
    const name = provider()
    const found = name && credential()
    if (!found) return { signedIn: false }
    return {
      signedIn: true, provider: name, wire: PROVIDERS[name].wire, model: read('models', {})[name] ?? null,
      label: name === 'chatgpt' ? 'Using ChatGPT plan' : PROVIDERS[name].label,
      id: `${name}:${found.id}`,
    }
  }

  function headers() {
    const name = provider()
    if (name === 'chatgpt') return LOCAL
    const { key } = credential()
    if (name === 'anthropic') return { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
    return key ? { authorization: `Bearer ${key}` } : {}
  }

  async function call(path, init = {}) {
    if (!status().signedIn) throw new Error('Not signed in')
    const base = credential().base ?? PROVIDERS[provider()].base
    const name = provider()
    const response = await send(base + path, { ...init, headers: { ...init.headers, ...headers() } })
    if (name === 'chatgpt' && !response.ok) {
      await askLocal()
      if (!local?.signedIn) { write('active', null); changed() }
    }
    return response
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
    const selected = list.some(model => model.id === saved) ? saved : pickModel(name, list)
    const { efforts = [], effort = null } = list.find(model => model.id === selected) ?? {}
    const wanted = read('efforts', {})[name]
    return { models: list, selected, effort: efforts.includes(wanted) ? wanted : effort }
  }

  return {
    status, models,
    selectEffort(level) { write('efforts', { ...read('efforts', {}), [provider()]: level }) },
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
    /** The ChatGPT accounts used on this computer, or null where plans cannot be used. */
    chatgpt: () => local?.accounts ?? null,
    /** How the sign-in that led to this page load went, if one did. */
    event,
    /** Whether the sign-out also reached the provider. */
    async signOut() {
      const name = provider()
      let confirmed = true
      if (name === 'chatgpt') {
        confirmed = (await (await send('./local/signout', { method: 'POST', headers: LOCAL })).json()).confirmed
        await askLocal()
        write('active', null)
        changed()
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

// The catalogue also names modes such as "ultra", which the API refuses.
const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
const USUAL = { efforts: ['low', 'medium', 'high'], effort: 'medium' }

export function listModels(provider, body) {
  if (provider === 'chatgpt') return (body.models ?? []).filter(model => model.visibility === 'list').map(model => {
    const efforts = LEVELS.filter(level => model.supported_reasoning_levels?.some(({ effort }) => effort === level))
    return { id: model.slug, label: model.display_name, context: model.context_window, efforts, effort: efforts.includes(model.default_reasoning_level) ? model.default_reasoning_level : efforts[0] }
  })
  const data = body.data ?? []
  const plain = (list, more = () => ({})) => list.map(model => ({ id: model.id, label: model.display_name ?? model.name ?? model.id, ...more(model) }))
  if (provider === 'openai') {
    return plain(data.filter(({ id }) => /^(gpt-|o\d)/.test(id) && !/audio|realtime|image|transcribe|tts|search|instruct|live/.test(id)).sort((a, b) => b.created - a.created), ({ id }) => /^(o\d|gpt-([5-9]|\d\d))/.test(id) ? USUAL : {})
  }
  if (provider === 'gemini') {
    return data.map(({ id }) => id.replace('models/', '')).filter(id => id.startsWith('gemini') && !/image|tts|embedding|live|audio/.test(id)).map(id => ({ id, label: id, ...USUAL }))
  }
  if (provider === 'openrouter') {
    const routers = ['openrouter/auto', 'openrouter/free']
    return [
      { id: routers[0], label: 'Auto (picks a model, uses credits)' },
      { id: routers[1], label: 'Free models only' },
      ...plain(data.filter(model => !routers.includes(model.id) && model.supported_parameters?.includes('tools')), model => ({ context: model.context_length, ...model.supported_parameters.includes('reasoning') && USUAL })),
    ]
  }
  if (provider === 'anthropic') {
    return plain(data, ({ max_input_tokens: context, capabilities }) => {
      const efforts = capabilities?.thinking?.types?.adaptive?.supported ? LEVELS.filter(level => capabilities.effort?.[level]?.supported) : []
      return { context, efforts, effort: efforts.includes('high') ? 'high' : efforts[0] }
    })
  }
  return plain(data)
}

export function pickModel(provider, list) {
  const find = pattern => list.find(model => pattern.test(model.id))?.id
  const preferred = { gemini: () => find(/^gemini-flash-latest$/) ?? find(/flash/), anthropic: () => find(/sonnet/) }[provider]?.()
  return preferred ?? list[0]?.id ?? null
}
