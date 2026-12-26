import * as siwc from './siwc.js'

// `keys` is where to get a key, `starts` how it looks. All of these let web pages call them.
export const PROVIDERS = {
  chatgpt: { label: 'ChatGPT plan', wire: 'responses', base: './local/openai' },
  anthropic: { label: 'Claude', wire: 'messages', base: 'https://api.anthropic.com/v1', keys: 'https://platform.claude.com/settings/keys', starts: /^sk-ant-/ },
  openai: { label: 'OpenAI', wire: 'responses', base: 'https://api.openai.com/v1', keys: 'https://platform.openai.com/api-keys', starts: /^sk-(proj|svcacct|admin)-/ },
  gemini: { label: 'Gemini', wire: 'chat', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keys: 'https://aistudio.google.com/apikey', starts: /^(AIza|AQ\.)/ },
  openrouter: { label: 'OpenRouter', wire: 'chat', base: 'https://openrouter.ai/api/v1', keys: 'https://openrouter.ai/settings/keys', starts: /^sk-or-/ },
  deepseek: { label: 'DeepSeek', wire: 'chat', base: 'https://api.deepseek.com/v1', keys: 'https://platform.deepseek.com/api_keys' },
  groq: { label: 'Groq', wire: 'chat', base: 'https://api.groq.com/openai/v1', keys: 'https://console.groq.com/keys', starts: /^gsk_/ },
  mistral: { label: 'Mistral', wire: 'chat', base: 'https://api.mistral.ai/v1', keys: 'https://console.mistral.ai/api-keys' },
  xai: { label: 'Grok', wire: 'chat', base: 'https://api.x.ai/v1', keys: 'https://console.x.ai', starts: /^xai-/ },
  together: { label: 'Together', wire: 'chat', base: 'https://api.together.xyz/v1', keys: 'https://api.together.ai/settings/api-keys', starts: /^tgp_/ },
  custom: { label: 'Own endpoint', wire: 'chat' },
}

/** Only when the key leaves no doubt. */
export const guessProvider = key => Object.keys(PROVIDERS).find(name => PROVIDERS[name].starts?.test(key)) ?? null

/** Every provider wraps its errors in its own way. */
export function reason(body) {
  const { error, detail, message } = [body].flat()[0] ?? {}
  const found = error?.message ?? error ?? detail ?? message
  return found && (typeof found === 'string' ? found : JSON.stringify(found))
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
    const name = provider()
    // OpenAI lets pages read its answers but not its refusals, so a local copy passes them along.
    const relayed = name === 'openai' && local
    const base = relayed ? './local/openai-key' : credential().base ?? PROVIDERS[name].base
    let response
    try { response = await send(base + path, { ...init, headers: { ...init.headers, ...headers(), ...relayed && LOCAL } }) } catch (error) {
      if (init.signal?.aborted) throw error
      throw new Error(name === 'openai'
        ? 'OpenAI refused, and does not let websites read why. Check that your key is allowed to use this model and that your account has credit.'
        : `${PROVIDERS[name].label} could not be reached. ${name === 'custom' ? 'Check the address, that it is running, and that it allows requests from this page.' : 'Check your connection.'}`)
    }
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
      if (!response.ok) throw new Error(`${PROVIDERS[name].label} said: ${reason(body) ?? `error ${response.status}`}`)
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
          if (!response.ok) throw new Error(`OpenRouter said: ${reason(await response.json().catch(() => null)) ?? response.status}`)
        }
        if (!(await models()).models.length) throw new Error(`${PROVIDERS[name].label} accepted the key, but offers it no models that can chat.`)
      } catch (error) {
        write('keys', before[0]); write('active', before[1]); modelCache = null
        throw error
      }
      changed()
    },
    /** The keys saved in this browser. */
    saved: () => Object.keys(read('keys', {})).map(name => ({ name, label: PROVIDERS[name].label, active: name === provider() })),
    use(name) { write('active', name); changed() },
    forget(name) {
      const { [name]: _, ...keys } = read('keys', {})
      write('keys', keys)
      if (name === provider()) write('active', null)
      changed()
    },
    /** Whether a ChatGPT plan is signed in, even if a key is in use now. */
    hasPlan: () => Boolean(local?.signedIn),
    /** The ChatGPT accounts used on this computer, or null where plans cannot be used. */
    chatgpt: () => local?.accounts ?? null,
    /** How the sign-in that led to this page load went, if one did. */
    event,
    /** Whether the sign-out also reached OpenAI. */
    async signOutChatGPT() {
      const { confirmed } = await (await send('./local/signout', { method: 'POST', headers: LOCAL })).json()
      await askLocal()
      if (provider() === 'chatgpt') write('active', null)
      changed()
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
  const data = [body.data ?? body].flat().filter(model => model?.id)
  const plain = (list, more = () => ({})) => list.map(model => ({ id: model.id, label: model.display_name ?? model.name ?? model.id, ...more(model) }))
  if (provider === 'openai') {
    return plain(data.filter(({ id }) => /^(gpt-|o\d)/.test(id) && !/audio|realtime|image|transcribe|tts|search|instruct|live|healthcare/.test(id)).sort((a, b) => b.created - a.created), ({ id }) => /^(o\d|gpt-([5-9]|\d\d))/.test(id) ? USUAL : {})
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
  // The rest name the same things differently, and mix in models that cannot chat.
  return plain(data.filter(({ id, type, capabilities, supported_features }) => !/whisper|tts|guard|embed|image|imagine|video|moderation|ocr|transcri|rerank|orpheus/i.test(id) && (type ?? 'chat').match(/chat|language|model|base/) && capabilities?.function_calling !== false && supported_features?.includes('tools') !== false),
    model => {
      const levels = model.effort?.supported_levels ?? model.reasoning_efforts ?? (/gpt-oss/.test(model.id) ? USUAL.efforts : [])
      const efforts = LEVELS.filter(level => levels.includes(level))
      const usual = model.effort?.default_level ?? 'medium'
      return { context: model.context_length ?? model.context_window ?? model.max_context_length, efforts, effort: efforts.includes(usual) ? usual : efforts[0] ?? null }
    })
}

export function pickModel(provider, list) {
  const find = pattern => list.find(model => pattern.test(model.id))?.id
  const preferred = { gemini: () => find(/^gemini-flash-latest$/) ?? find(/flash/), anthropic: () => find(/sonnet/), groq: () => find(/gpt-oss-120b/), mistral: () => find(/^mistral-(large|medium)-latest$/), xai: () => find(/^grok-\d/) }[provider]?.()
  return preferred ?? list[0]?.id ?? null
}
