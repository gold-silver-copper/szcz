import * as siwc from './siwc.js'

// `keys` is where to get a key, `starts` how it looks, `prefer` the model to begin with.
// All of these let web pages call them.
export const PROVIDERS = {
  chatgpt: { label: 'ChatGPT plan', wire: 'responses', base: './local/openai' },
  anthropic: { label: 'Claude', wire: 'messages', base: 'https://api.anthropic.com/v1', keys: 'https://platform.claude.com/settings/keys', starts: /^sk-ant-/, prefer: /sonnet/ },
  openai: { label: 'OpenAI', wire: 'responses', base: 'https://api.openai.com/v1', keys: 'https://platform.openai.com/api-keys', starts: /^sk-(proj|svcacct|admin)-/ },
  gemini: { label: 'Gemini', wire: 'chat', base: 'https://generativelanguage.googleapis.com/v1beta/openai', keys: 'https://aistudio.google.com/apikey', starts: /^(AIza|AQ\.)/, prefer: /flash-latest$/ },
  openrouter: { label: 'OpenRouter', wire: 'chat', base: 'https://openrouter.ai/api/v1', keys: 'https://openrouter.ai/settings/keys', starts: /^sk-or-/ },
  deepseek: { label: 'DeepSeek', wire: 'chat', base: 'https://api.deepseek.com/v1', keys: 'https://platform.deepseek.com/api_keys' },
  groq: { label: 'Groq', wire: 'chat', base: 'https://api.groq.com/openai/v1', keys: 'https://console.groq.com/keys', starts: /^gsk_/, prefer: /gpt-oss-120b/ },
  mistral: { label: 'Mistral', wire: 'chat', base: 'https://api.mistral.ai/v1', keys: 'https://console.mistral.ai/api-keys', prefer: /^mistral-(large|medium)-latest$/ },
  xai: { label: 'Grok', wire: 'chat', base: 'https://api.x.ai/v1', keys: 'https://console.x.ai', starts: /^xai-/, prefer: /^grok-\d/ },
  together: { label: 'Together', wire: 'chat', base: 'https://api.together.xyz/v1', keys: 'https://api.together.ai/settings/api-keys', starts: /^tgp_/ },
  custom: { label: 'Own endpoint', wire: 'chat' },
}
const ENDPOINT = { responses: '/responses', chat: '/chat/completions', messages: '/messages' }
const LOCAL = { 'x-szcz': '1' }

/** Only when the key leaves no doubt. */
export const guessProvider = key => Object.keys(PROVIDERS).find(name => PROVIDERS[name].starts?.test(key)) ?? null

/** What a provider said when it refused. Each wraps it in its own way. */
export async function refusal(response, label) {
  const body = [await response.json().catch(() => null)].flat()[0] ?? {}
  const { error, detail, message } = body
  const found = error?.message ?? error ?? detail ?? message ?? `error ${response.status}`
  return Object.assign(new Error(`${label} said: ${typeof found === 'string' ? found : JSON.stringify(found)}`), { status: response.status, code: error?.code ?? error?.type ?? body.code })
}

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
  const credential = () => provider() === 'chatgpt' ? (local?.signedIn ? local : null) : read('keys', {})[provider()]
  const use = name => { write('active', name); modelCache = null; onChange() }

  function status() {
    const name = provider()
    const found = credential()
    return found ? { signedIn: true, provider: name, ...PROVIDERS[name], id: `${name}:${found.id}` } : { signedIn: false }
  }

  function headers(name, key) {
    if (name === 'chatgpt') return LOCAL
    if (name === 'anthropic') return { 'x-api-key': key, 'anthropic-version': '2023-06-01', 'anthropic-dangerous-direct-browser-access': 'true' }
    return key ? { authorization: `Bearer ${key}` } : {}
  }

  /** Sends a request with the credentials added. Throws the provider's reason if it refuses. */
  async function call(path, init = {}) {
    const name = provider()
    const found = credential()
    if (!found) throw new Error('Not signed in')
    const { label, base } = PROVIDERS[name]
    // OpenAI lets pages read its answers but not its refusals, so a local copy passes them along.
    const relayed = name === 'openai' && local
    let response
    try {
      response = await send((relayed ? './local/openai-key' : found.base ?? base) + path, { ...init, headers: { ...init.headers, ...headers(name, found.key), ...relayed && LOCAL } })
    } catch (error) {
      if (init.signal?.aborted) throw error
      throw new Error(name === 'openai'
        ? 'OpenAI refused, and does not let websites read why. Check that your key is allowed to use this model and that your account has credit.'
        : `${label} could not be reached. ${name === 'custom' ? 'Check the address, that it is running, and that it allows requests from this page.' : 'Check your connection.'}`)
    }
    if (response.ok) return response
    const error = await refusal(response, label)
    if (name === 'chatgpt') {
      await askLocal()
      if (!local?.signedIn) use(null)
    }
    throw error
  }

  /** `selected` is one of `models`, or null. */
  async function models() {
    const name = provider()
    if (!credential()) return { models: [], selected: null }
    modelCache ??= call('/models' + (name === 'anthropic' ? '?limit=100' : ''))
      .then(async response => listModels(name, await response.json()))
      .catch(error => { modelCache = null; throw error })
    const list = await modelCache
    const choice = read('choice', {})[name] ?? {}
    const selected = list.find(({ id }) => id === choice.model) ?? list.find(({ id }) => PROVIDERS[name].prefer?.test(id)) ?? list[0] ?? null
    return { models: list, selected, effort: selected?.efforts.includes(choice.effort) ? choice.effort : selected?.effort }
  }

  async function useKey(name, key, base) {
    const [keys, active] = [read('keys', {}), provider()]
    write('keys', { ...keys, [name]: { key, base, id: crypto.randomUUID() } })
    write('active', name)
    modelCache = null
    try {
      if (name === 'openrouter') await call('/key') // its model list is public, so it proves nothing
      if (!(await models()).selected) throw new Error(`${PROVIDERS[name].label} accepted the key, but offers it no models that can chat.`)
    } catch (error) {
      write('keys', keys)
      write('active', active)
      modelCache = null
      throw error
    }
    onChange()
  }

  return {
    status, models, use, useKey,
    /** Remembers a `{ model }` or an `{ effort }` for this provider. */
    choose(part) { const all = read('choice', {}); write('choice', { ...all, [provider()]: { ...all[provider()], ...part } }) },
    request: (body, signal) => call(ENDPOINT[status().wire], { method: 'POST', body: JSON.stringify(body), headers: { 'content-type': 'application/json' }, signal }),
    /** What is connected in this browser and on this computer. */
    connected: () => [...local?.signedIn ? ['chatgpt'] : [], ...Object.keys(read('keys', {}))],
    /** The ChatGPT accounts used on this computer, or null where plans cannot be used. */
    chatgpt: () => local?.accounts ?? null,
    /** How the sign-in that led to this page load went, if one did. */
    event,
    /** Forgets a key, or ends the ChatGPT session. Returns whether that is certain. */
    async disconnect(name) {
      let confirmed = true
      if (name === 'chatgpt') {
        ({ confirmed } = await (await send('./local/signout', { method: 'POST', headers: LOCAL })).json())
        await askLocal()
      } else {
        const { [name]: _, ...keys } = read('keys', {})
        write('keys', keys)
      }
      use(name === provider() ? null : provider())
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
      if (!response.ok) throw await refusal(response, 'OpenRouter')
      await useKey('openrouter', (await response.json()).key)
    },
  }
}

// --- model lists. Everyone names the same things differently.

const LEVELS = ['low', 'medium', 'high', 'xhigh', 'max'] // some lists also name modes that the API refuses
const CANNOT_CHAT = /whisper|tts|guard|embed|image|imagine|video|moderation|ocr|transcri|rerank|orpheus/i
const USABLE = {
  chatgpt: ({ visibility }) => visibility === 'list',
  openai: ({ id }) => /^(gpt-|o\d)/.test(id) && !/audio|realtime|search|instruct|live|healthcare/.test(id),
  gemini: ({ id }) => /gemini/.test(id) && !/live|audio/.test(id),
  openrouter: ({ supported_parameters }) => supported_parameters?.includes('tools'),
}
const ROUTERS = [['openrouter/auto', 'Auto (picks a model, uses credits)'], ['openrouter/free', 'Free models only']].map(([id, label]) => ({ id, label, efforts: [], sees: false }))

const usable = ({ id, type = 'chat', capabilities, supported_features }) => !CANNOT_CHAT.test(id) && /chat|language|model|base/.test(type ?? 'chat') &&
  capabilities?.function_calling !== false && supported_features?.includes('tools') !== false

const BLIND = ['deepseek', 'groq', 'together', 'custom'] // unless the list says otherwise

function describe(model, provider) {
  const id = model.id.replace('models/', '')
  const { capabilities, effort } = model
  const adaptive = capabilities?.thinking?.types?.adaptive?.supported
  const levels = model.supported_reasoning_levels?.map(level => level.effort) ?? effort?.supported_levels ?? model.reasoning_efforts ??
    (adaptive ? LEVELS.filter(level => capabilities.effort?.[level]?.supported)
      : /^(o\d|gpt-([5-9]|\d\d)|gemini)|gpt-oss/.test(id) || model.supported_parameters?.includes('reasoning') ? ['low', 'medium', 'high'] : [])
  const efforts = LEVELS.filter(level => levels.includes(level))
  const usual = model.default_reasoning_level ?? effort?.default_level ?? (adaptive ? 'high' : 'medium')
  return {
    id, label: model.display_name ?? model.name ?? id, efforts, effort: efforts.includes(usual) ? usual : efforts[0] ?? null,
    sees: (model.input_modalities ?? model.architecture?.input_modalities)?.includes('image') ?? capabilities?.vision ?? !BLIND.includes(provider),
    context: model.context_window ?? model.context_length ?? model.max_context_length ?? model.max_input_tokens,
  }
}

export function listModels(provider, body) {
  const data = [body.models ?? body.data ?? body].flat().map(model => ({ ...model, id: model.slug ?? model.id })).filter(({ id }) => id)
  if (provider === 'openai') data.sort((a, b) => b.created - a.created)
  const list = data.filter(model => usable(model) && (USABLE[provider]?.(model) ?? true)).map(model => describe(model, provider))
  return provider === 'openrouter' ? [...ROUTERS, ...list.filter(({ id }) => !ROUTERS.some(router => router.id === id))] : list
}
