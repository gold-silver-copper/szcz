import assert from 'node:assert/strict'
import { access, readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import * as siwc from '../kernel/siwc.js'
import { guessProvider, listModels, pickModel } from '../kernel/accounts.js'
import { repair } from '../seed/app/agent.js'
import { sse, stream } from '../seed/app/ai.js'
import { json, jwt, keys } from './openai.mjs'

const answers = (body, status) => async url => url.endsWith('jwks.json') ? json(keys) : json(body, status)
const start = (registration = null) => siwc.begin({ registration, hostId: 'urn:uuid:1', redirectUri: 'http://127.0.0.1:1455/auth/callback' })
const claims = (pending, changes) => ({ iss: siwc.ISSUER, aud: 'oaiapp_1', exp: Date.now() / 1000 + 60, nonce: pending.nonce, sub: 'user', email: 'a@b.c', ...changes })
const tokens = (id_token, scope = 'openid chatgpt.tokens.use.direct') => ({ access_token: 'at', refresh_token: 'rt', id_token, scope, expires_in: 3600 })
const callback = pending => `?code=abc&state=${pending.state}&client_id=oaiapp_1`

test('the authorization request follows the open-source contract', async () => {
  const pending = await start()
  const query = new URL(pending.url).searchParams
  assert.equal(query.get('client_id'), 'dynamic_agent_client')
  assert.equal(query.get('agent_name_hint'), 'szcz')
  assert.equal(query.get('resource'), 'https://api.openai.com/v1')
  assert.match(query.get('scope'), /chatgpt\.tokens\.use\.direct/)
  assert.equal(query.get('code_challenge'), Buffer.from(await crypto.subtle.digest('SHA-256', Buffer.from(pending.verifier))).toString('base64url'))
  const again = new URL((await start({ clientId: 'oaiapp_1', email: 'a@b.c' })).url).searchParams
  assert.equal(again.get('client_id'), 'oaiapp_1')
  assert.equal(again.get('login_hint'), 'a@b.c')
  assert.equal(again.has('agent_name_hint'), false)
})

test('a callback becomes a session', async () => {
  const pending = await start()
  let sent
  const result = await siwc.finish(pending, callback(pending), async (url, init) => { if (init) sent = { url, body: init.body }; return answers(tokens(jwt(claims(pending))))(url) })
  assert.equal(sent.url, 'https://auth.openai.com/api/accounts/oauth/token')
  assert.equal(sent.body.get('client_id'), 'oaiapp_1')
  assert.equal(sent.body.get('code_verifier'), pending.verifier)
  assert.equal(sent.body.get('redirect_uri'), pending.redirectUri)
  assert.equal(result.session.accessToken, 'at')
  assert.equal(result.planUse, true)
})

test('bad callbacks are refused before any code is sent', async () => {
  const pending = await start()
  const never = () => assert.fail('must not exchange')
  const refused = (text, pattern, from = pending) => assert.rejects(siwc.finish(from, text, never), pattern)
  await refused('', /too old/)
  await refused(callback({ state: 'other' }), /too old/)
  await refused(`${callback(pending)}&iss=https%3A%2F%2Fevil.example`, /did not come from OpenAI/)
  await refused(`?error=access_denied&state=${pending.state}`, /declined/)
  await refused(`?code=abc&state=${pending.state}`, /no sign-in code/)
  const saved = await start({ clientId: 'oaiapp_2' })
  await refused(callback(saved), /different account registration/, saved)
})

test('identity tokens for someone or something else are refused', async () => {
  const pending = await start()
  for (const change of [{ iss: 'x' }, { aud: 'x' }, { exp: 1 }, { nonce: 'x' }, { sub: '' }]) {
    await assert.rejects(siwc.finish(pending, callback(pending), answers(tokens(jwt(claims(pending, change))))), /did not match/, JSON.stringify(change))
  }
  const good = jwt(claims(pending))
  const [head, , signature] = good.split('.')
  const forged = `${head}.${jwt(claims(pending, { sub: 'other' })).split('.')[1]}.${signature}`
  await assert.rejects(siwc.finish(pending, callback(pending), answers(tokens(forged))), /did not match/)
  await assert.rejects(siwc.finish(pending, callback(pending), answers(tokens(jwt(claims(pending), { alg: 'none' })))), /could not be checked/)
})

test('missing plan permission asks for consent next time', async () => {
  const pending = await start()
  const result = await siwc.finish(pending, callback(pending), answers(tokens(jwt(claims(pending)), 'openid')))
  assert.equal(result.planUse, false)
  assert.equal(new URL((await start(result.registration)).url).searchParams.get('prompt'), 'consent')
})

test('refresh rotates the token, and tells dead sessions from outages', async () => {
  const session = { clientId: 'oaiapp_1', refreshToken: 'old' }
  assert.equal((await siwc.refresh(session, async () => json({ access_token: 'a2', refresh_token: 'r2' }))).refreshToken, 'r2')
  const fail = (body, status) => siwc.refresh(session, async () => json(body, status)).catch(error => siwc.isDead(error))
  assert.equal(await fail({ error: 'invalid_grant' }, 400), true)
  assert.equal(await fail({}, 503), false)
})

test('keys and models are recognised', () => {
  assert.deepEqual(['sk-ant-1', 'sk-or-1', 'sk-proj-1', 'AIza1', 'hm'].map(guessProvider), ['anthropic', 'openrouter', 'openai', 'gemini', null])
  const levels = ['low', 'high', 'ultra'].map(effort => ({ effort }))
  assert.deepEqual(listModels('chatgpt', { models: [{ slug: 'a', display_name: 'A', visibility: 'list', context_window: 9, supported_reasoning_levels: levels, default_reasoning_level: 'high' }, { slug: 'b', visibility: 'hide' }] }),
    [{ id: 'a', label: 'A', context: 9, efforts: ['low', 'high'], effort: 'high' }])
  const gemini = listModels('gemini', { data: [{ id: 'models/gemini-3-pro' }, { id: 'models/gemini-flash-latest' }, { id: 'models/gemini-3-image' }] })
  assert.equal(gemini.length, 2)
  assert.equal(pickModel('gemini', gemini), 'gemini-flash-latest')
})

// --- wire formats

const events = (...list) => new Response(list.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''))
async function ask(status, response, transcript = [{ role: 'user', text: 'hi' }]) {
  let body
  const llm = { status: () => ({ id: 'x', ...status }), request: async sent => { body = sent; return response } }
  const tools = [{ name: 'read', description: 'd', parameters: { type: 'object' } }]
  let message
  for await (const part of stream({ llm, model: 'm', system: 's', tools, transcript })) message = part.message ?? message
  return { body, message }
}

test('events split at any byte are put back together', async () => {
  const bytes = new TextEncoder().encode('event: x\r\ndata: {"a":"zażółć"}\r\n\r\ndata: {"a":2}\n\ndata: [DONE]\n\n')
  const body = new ReadableStream({ start(controller) { for (const byte of bytes) controller.enqueue(Uint8Array.of(byte)); controller.close() } })
  const seen = []
  for await (const event of sse(body)) seen.push(event.a)
  assert.deepEqual(seen, ['zażółć', 2])
})

test('ChatGPT plan requests stay within the preview limits', async () => {
  const call = { type: 'function_call', id: 'fc', call_id: 'c1', name: 'read', namespace: 'szcz', arguments: '{}' }
  const reasoning = { type: 'reasoning', id: 'rs', encrypted_content: 'secret' }
  const reply = () => events({ type: 'response.output_item.done', item: reasoning }, { type: 'response.output_item.done', item: call }, { type: 'response.completed' })
  const status = { wire: 'responses', provider: 'chatgpt' }
  const { body, message } = await ask(status, reply())
  assert.equal(body.store, false)
  assert.equal(body.stream, true)
  assert.deepEqual(Object.keys(body).sort(), ['input', 'instructions', 'model', 'store', 'stream', 'tools'])
  assert.equal(body.tools[0].type, 'namespace')
  assert.deepEqual(message.calls, [{ id: 'c1', name: 'read', args: '{}' }])
  const transcript = [{ role: 'user', text: 'hi' }, message, { role: 'tool', id: 'c1', name: 'read', text: 'ok' }]
  assert.deepEqual((await ask(status, reply(), transcript)).body.input.slice(1, 3), [reasoning, call])
  const other = (await ask({ ...status, id: 'y' }, reply(), transcript)).body.input
  assert.deepEqual(other[1], { type: 'function_call', call_id: 'c1', name: 'read', arguments: '{}', namespace: 'szcz' })
})

test('chat completions keep parallel calls and signatures', async () => {
  const part = (id, args, extra) => ({ choices: [{ delta: { tool_calls: [{ index: 0, id, function: { name: 'read', arguments: args }, ...extra }] } }] })
  const { message } = await ask({ wire: 'chat' }, events(part('a', '{"p":', { extra_content: { sig: 1 } }), part(undefined, '1}'), part('b', '{}'), { choices: [{ delta: {}, finish_reason: 'tool_calls' }] }))
  assert.deepEqual(message.calls.map(call => [call.id, call.args]), [['a', '{"p":1}'], ['b', '{}']])
  assert.deepEqual(message.raw.items[0].tool_calls[0].extra_content, { sig: 1 })
})

test('Claude messages keep thinking and merge tool results', async () => {
  const { message } = await ask({ wire: 'messages' }, events(
    { type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'signature_delta', signature: 'S' } },
    { type: 'content_block_start', index: 1, content_block: { type: 'tool_use', id: 't', name: 'read', input: {} } },
    { type: 'content_block_delta', index: 1, delta: { type: 'input_json_delta', partial_json: '{"path":"a"}' } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' }))
  assert.deepEqual(message.raw.items, [{ type: 'thinking', thinking: 'hm', signature: 'S' }, { type: 'tool_use', id: 't', name: 'read', input: { path: 'a' } }])
  const { body } = await ask({ wire: 'messages' }, events({ type: 'message_stop' }), [{ role: 'user', text: 'hi' }, message, { role: 'tool', id: 't', text: 'x' }, { role: 'user', text: 'go' }])
  assert.deepEqual(body.messages.map(turn => [turn.role, turn.content.length]), [['user', 1], ['assistant', 2], ['user', 2]])
})

test('a reply that stops early is an error, not a short answer', async () => {
  await assert.rejects(ask({ wire: 'responses' }, events({ type: 'response.output_text.delta', delta: 'a' })), /cut off/)
  await assert.rejects(ask({ wire: 'chat' }, events({ choices: [{ delta: { content: 'a' } }] })), /cut off/)
  await assert.rejects(ask({ wire: 'messages' }, events({ type: 'message_delta', delta: { stop_reason: 'end_turn' } })), /cut off/)
  await assert.rejects(ask({ wire: 'responses' }, events({ type: 'response.failed', response: { error: { code: 'subscription_sharing_usage_limit_exceeded', message: 'limit' } } })), { code: 'subscription_sharing_usage_limit_exceeded' })
})

test('thinking and effort work in every format', async () => {
  const seen = async (status, response) => {
    let body
    const llm = { status: () => ({ id: 'x', ...status }), request: async sent => { body = sent; return response } }
    const parts = []
    for await (const part of stream({ llm, model: 'm', effort: 'high', system: 's', tools: [], transcript: [{ role: 'user', text: 'hi' }] })) if (part.thinking) parts.push(part.thinking)
    return { body, thinking: parts.join('') }
  }
  const plan = await seen({ wire: 'responses', provider: 'chatgpt' }, events({ type: 'response.reasoning_summary_text.delta', delta: 'hm' }, { type: 'response.completed' }))
  assert.deepEqual([plan.body.reasoning, plan.thinking], [{ effort: 'high', summary: 'auto' }, 'hm'])
  const router = await seen({ wire: 'chat', provider: 'openrouter' }, events({ choices: [{ delta: { reasoning: 'hm' }, finish_reason: 'stop' }] }))
  assert.deepEqual([router.body.reasoning, router.thinking], [{ effort: 'high' }, 'hm'])
  const claude = await seen({ wire: 'messages' }, events({ type: 'content_block_start', index: 0, content_block: { type: 'thinking', thinking: '' } }, { type: 'content_block_delta', index: 0, delta: { type: 'thinking_delta', thinking: 'hm' } }, { type: 'message_stop' }))
  assert.deepEqual([claude.body.output_config, claude.thinking], [{ effort: 'high' }, 'hm'])
})

test('interrupted calls get a result', () => {
  const calls = [{ id: '1', name: 'a' }, { id: '2', name: 'b' }]
  const fixed = repair([{ role: 'assistant', calls }, { role: 'tool', id: '1', name: 'a', text: 'x' }])
  assert.deepEqual(fixed.filter(entry => entry.role === 'tool').map(entry => entry.id).sort(), ['1', '2'])
})

test('every shipped file is listed and every listed file exists', async () => {
  const at = path => new URL(`../${path}`, import.meta.url)
  const manifest = JSON.parse(await readFile(at('seed/manifest.json')))
  assert.deepEqual([...manifest].sort(), (await readdir(at('seed/app'))).map(name => `app/${name}`).sort())
  const worker = await readFile(at('sw.js'), 'utf8')
  for (const [, path] of worker.match(/const SHELL = \[(.*)\]/)[1].matchAll(/'([^']+)'/g)) await access(at(path))
  for (const name of await readdir(at('kernel'))) assert.ok(worker.includes(`'kernel/${name}'`), name)
})
