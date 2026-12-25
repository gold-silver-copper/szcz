// Sign in with ChatGPT for open-source apps:
// https://developers.openai.com/siwc/token-sharing-open-source/sign-in
export const ISSUER = 'https://auth.openai.com'
export const RESOURCE = 'https://api.openai.com/v1'
const AUTHORIZE = `${ISSUER}/api/accounts/authorize`
const TOKEN = `${ISSUER}/api/accounts/oauth/token`
const REVOKE = `${ISSUER}/api/accounts/oauth/revoke`
const PLAN_SCOPE = 'chatgpt.tokens.use.direct'
const SCOPE = `openid profile email offline_access resource.invoke ${PLAN_SCOPE}`
const NEW_CLIENT = 'dynamic_agent_client'
const DEAD = ['invalid_grant', 'invalid_refresh_token', 'token_expired', 'refresh_token_expired', 'refresh_token_invalidated', 'refresh_token_reused']

const base64url = bytes => btoa(String.fromCharCode(...bytes)).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
export const random = () => base64url(crypto.getRandomValues(new Uint8Array(32)))
export const challenge = async verifier => base64url(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(verifier))))

export class SignInError extends Error {
  constructor(message, code) { super(message); this.code = code }
}

/** `registration` is a saved `{ clientId, sub, email, consent }`, or null for a new one. */
export async function begin({ registration, hostId, redirectUri }) {
  const pending = { registration, redirectUri, state: random(), nonce: random(), verifier: random() }
  const query = new URLSearchParams({
    client_id: registration?.clientId ?? NEW_CLIENT,
    ext_agent_host_id: hostId,
    response_type: 'code',
    redirect_uri: redirectUri,
    scope: SCOPE,
    resource: RESOURCE,
    state: pending.state,
    nonce: pending.nonce,
    code_challenge_method: 'S256',
    code_challenge: await challenge(pending.verifier),
  })
  if (!registration) query.set('agent_name_hint', 'szcz')
  if (registration?.email) query.set('login_hint', registration.email)
  if (registration?.consent) query.set('prompt', 'consent')
  return { ...pending, url: `${AUTHORIZE}?${query}` }
}

/** Turns the query of the callback into a session. */
export async function finish(pending, query, request = fetch) {
  const callback = new URLSearchParams(query)
  if (callback.get('state') !== pending.state) throw new SignInError('That sign-in is too old. Try again.')
  if (callback.has('iss') && callback.get('iss') !== ISSUER) throw new SignInError('The answer did not come from OpenAI.')
  if (callback.has('error')) {
    throw new SignInError(callback.get('error') === 'access_denied' ? 'You declined access. Sign in again to change that.' : `OpenAI said: ${callback.get('error_description') ?? callback.get('error')}`, callback.get('error'))
  }
  const issued = callback.get('client_id')
  const saved = pending.registration?.clientId
  if (saved && issued && issued !== saved) throw new SignInError('OpenAI answered for a different account registration.')
  const clientId = saved ?? issued
  if (!clientId || clientId === NEW_CLIENT || !callback.get('code')) throw new SignInError('OpenAI sent no sign-in code. Try again.')

  const tokens = await post(request, TOKEN, {
    grant_type: 'authorization_code', client_id: clientId, code: callback.get('code'),
    code_verifier: pending.verifier, redirect_uri: pending.redirectUri, resource: RESOURCE,
  })
  const claims = await checkIdToken(tokens.id_token, { clientId, nonce: pending.nonce }, request)
  if (pending.registration?.sub && pending.registration.sub !== claims.sub) throw new SignInError('That is a different ChatGPT account. Use “Another ChatGPT account” instead.')
  const planUse = (tokens.scope ?? '').split(' ').includes(PLAN_SCOPE)
  return {
    registration: { clientId, sub: claims.sub, email: claims.email ?? '', consent: !planUse },
    planUse,
    session: { clientId, email: claims.email ?? '', ...lifetime(tokens) },
  }
}

const decode = text => Uint8Array.from(atob(text.replaceAll('-', '+').replaceAll('_', '/')), c => c.charCodeAt(0))
const parse = text => JSON.parse(new TextDecoder().decode(decode(text)))

export async function checkIdToken(token, { clientId, nonce }, request = fetch) {
  let claims, signed
  try {
    const [head, payload, signature] = token.split('.')
    const { kid, alg } = parse(head)
    claims = parse(payload)
    const { keys } = await (await request(`${ISSUER}/.well-known/jwks.json`)).json()
    const jwk = keys.find(key => key.kid === kid)
    if (alg !== 'RS256' || !jwk) throw new Error('unknown key')
    const rsa = { name: 'RSASSA-PKCS1-v1_5', hash: 'SHA-256' }
    const key = await crypto.subtle.importKey('jwk', { kty: jwk.kty, n: jwk.n, e: jwk.e }, rsa, false, ['verify'])
    signed = await crypto.subtle.verify(rsa, key, decode(signature), new TextEncoder().encode(`${head}.${payload}`))
  } catch (error) {
    throw new SignInError(`OpenAI's identity token could not be checked (${error.message}). Try again.`)
  }
  const ok = signed && claims.iss === ISSUER && [claims.aud].flat().includes(clientId) && claims.exp > Date.now() / 1000 - 5 && claims.nonce === nonce && typeof claims.sub === 'string' && claims.sub.trim()
  if (!ok) throw new SignInError('The identity token did not match this sign-in.')
  return claims
}

export async function refresh(session, request = fetch) {
  const tokens = await post(request, TOKEN, {
    grant_type: 'refresh_token', client_id: session.clientId, refresh_token: session.refreshToken, resource: RESOURCE,
  })
  return { ...session, ...lifetime(tokens, session) }
}

/** Whether OpenAI confirmed that the session has ended. */
export async function revoke(session, request = fetch) {
  for (let attempt = 0; attempt < 3; attempt++) {
    try {
      const response = await request(REVOKE, { method: 'POST', body: new URLSearchParams({ token: session.refreshToken, token_type_hint: 'refresh_token', client_id: session.clientId }) })
      if (response.ok) return true
      if (response.status < 500) return false
    } catch {}
    await new Promise(resolve => setTimeout(resolve, 400 * 2 ** attempt))
  }
  return false
}

export const isDead = error => DEAD.includes(error.code)

const lifetime = (tokens, old) => ({
  accessToken: tokens.access_token,
  refreshToken: tokens.refresh_token ?? old?.refreshToken,
  expiresAt: Date.now() + (tokens.expires_in ?? 3600) * 1000,
})

async function post(request, url, fields) {
  const response = await request(url, { method: 'POST', body: new URLSearchParams(fields) })
  const body = await response.json().catch(() => ({}))
  if (response.ok && body.access_token) return body
  const code = body.error?.code ?? body.error
  throw new SignInError(`OpenAI refused the sign-in (${body.error_description ?? body.error?.message ?? code ?? response.status}). Try again.`, code)
}
