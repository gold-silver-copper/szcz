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

export function parseCallback(text) {
  const query = text.trim().split('#')[0]
  return new URLSearchParams(query.includes('?') ? query.slice(query.indexOf('?') + 1) : query)
}

export const matches = (pending, text) => parseCallback(text).get('state') === pending.state

/** Turns the callback address into a session. */
export async function finish(pending, text, request = fetch) {
  const callback = parseCallback(text)
  if (!callback.get('state')) throw new SignInError('That is not the whole address. Copy everything in the address bar, starting with http://127.0.0.1')
  if (callback.get('state') !== pending.state) throw new SignInError('That address is from an older attempt. Press the button again and use the new one.')
  if (callback.has('iss') && callback.get('iss') !== ISSUER) throw new SignInError('The answer did not come from OpenAI.')
  if (callback.has('error')) {
    throw new SignInError(callback.get('error') === 'access_denied' ? 'You declined access. Press the button to try again.' : `OpenAI said: ${callback.get('error_description') ?? callback.get('error')}`, callback.get('error'))
  }
  const issued = callback.get('client_id')
  const saved = pending.registration?.clientId
  if (saved && issued && issued !== saved) throw new SignInError('OpenAI answered for a different account registration.')
  const clientId = saved ?? issued
  if (!clientId || clientId === NEW_CLIENT || !callback.get('code')) throw new SignInError('The address has no sign-in code in it. Copy all of it and try again.')

  const tokens = await post(request, TOKEN, {
    grant_type: 'authorization_code', client_id: clientId, code: callback.get('code'),
    code_verifier: pending.verifier, redirect_uri: pending.redirectUri, resource: RESOURCE,
  })
  const claims = checkIdToken(tokens.id_token, { clientId, nonce: pending.nonce })
  if (pending.registration?.sub && pending.registration.sub !== claims.sub) throw new SignInError('That is a different ChatGPT account. Use "Another ChatGPT account" instead.')
  const planUse = (tokens.scope ?? '').split(' ').includes(PLAN_SCOPE)
  return {
    registration: { clientId, sub: claims.sub, email: claims.email ?? '', consent: !planUse },
    planUse,
    session: { clientId, email: claims.email ?? '', ...lifetime(tokens) },
  }
}

// OpenAI's JWKS has no CORS header, so a page cannot fetch the signing key. The
// token came straight from OpenAI's token endpoint over TLS, which OpenID Connect
// Core 3.1.3.7 accepts in place of the signature. Every claim is still checked.
export function checkIdToken(token, { clientId, nonce, now = Date.now() / 1000 }) {
  let claims
  try {
    const payload = token.split('.')[1].replaceAll('-', '+').replaceAll('_', '/')
    claims = JSON.parse(new TextDecoder().decode(Uint8Array.from(atob(payload), c => c.charCodeAt(0))))
  } catch {
    throw new SignInError('OpenAI sent an identity token that cannot be read.')
  }
  const ok = claims.iss === ISSUER && [claims.aud].flat().includes(clientId) && claims.exp > now - 5 && claims.nonce === nonce && typeof claims.sub === 'string' && claims.sub.trim()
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
