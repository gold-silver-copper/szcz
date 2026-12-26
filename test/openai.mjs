// Plays OpenAI: sign-in, tokens, models and answers. Nothing here leaves the machine.
import { generateKeyPairSync, sign } from 'node:crypto'

const { publicKey, privateKey } = generateKeyPairSync('rsa', { modulusLength: 2048 })
const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
export const keys = { keys: [{ ...publicKey.export({ format: 'jwk' }), kid: 'k1' }] }
export function jwt(claims, head = { alg: 'RS256', kid: 'k1' }) {
  const text = `${encode(head)}.${encode(claims)}`
  return `${text}.${sign('sha256', text, privateKey).toString('base64url')}`
}
export const json = (body, status = 200) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })

export function playOpenAI() {
  const seen = { authorize: null, tokens: [], revoked: [], auth: [], bodies: [], deny: false, expired: false, dead: false }
  let count = 0
  const request = async (url, init = {}) => {
    const path = String(url).replace(/^https:\/\/(auth|api)\.openai\.com/, '$1')
    const form = () => Object.fromEntries(new URLSearchParams(init.body))
    if (path === 'auth/.well-known/jwks.json') return json(keys)
    if (path === 'auth/api/accounts/oauth/revoke') { seen.revoked.push(form()); return json({}) }
    if (path === 'auth/api/accounts/oauth/token') {
      seen.tokens.push(form())
      if (seen.dead) return json({ error: 'invalid_grant' }, 400)
      count++
      const claims = { iss: 'https://auth.openai.com', aud: 'oaiapp_test', exp: Date.now() / 1000 + 3600, nonce: seen.authorize.get('nonce'), sub: 'u1', email: 'fox@example.com' }
      return json({ access_token: `SECRET-ACCESS-${count}`, refresh_token: `SECRET-REFRESH-${count}`, id_token: jwt(claims), expires_in: 3600, scope: seen.authorize.get('scope') })
    }
    const token = init.headers.authorization
    seen.auth.push(token)
    if (seen.expired && token === 'Bearer SECRET-ACCESS-1') return json({ detail: 'expired' }, 401)
    if (path === 'api/v1/models') return json({ models: [{ slug: 'gpt-test', display_name: 'GPT Test', visibility: 'list', context_window: 1000, default_reasoning_level: 'low', supported_reasoning_levels: [{ effort: 'low' }, { effort: 'high' }] }] })
    seen.bodies.push(JSON.parse(init.body))
    const text = 'Hello from your plan.'
    const events = [{ type: 'response.output_text.delta', delta: text }, { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } }, { type: 'response.completed', response: { usage: { input_tokens: 100, output_tokens: 20 } } }]
    return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
  }
  /** What the consent page does: send the browser back. */
  const approve = query => {
    seen.authorize = query
    const back = new URL(query.get('redirect_uri'))
    const answer = seen.deny ? { error: 'access_denied' } : { code: 'c0de', client_id: 'oaiapp_test', iss: 'https://auth.openai.com' }
    back.search = new URLSearchParams({ ...answer, state: query.get('state') })
    return back.href
  }
  return { seen, request, approve }
}
