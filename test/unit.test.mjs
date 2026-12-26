import assert from 'node:assert/strict'
import { readdir, readFile } from 'node:fs/promises'
import test from 'node:test'
import * as siwc from '../kernel/siwc.js'
import { guessProvider, listModels, refusal } from '../kernel/accounts.js'
import { repair, run } from '../seed/app/agent.js'
import { sse, stream } from '../seed/app/ai.js'
import { fromMarkdown } from '../seed/app/html.js'
import { compact, contextSize, cutPoint, TOO_LONG, visible } from '../seed/app/compact.js'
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
  assert.deepEqual(['sk-ant-1', 'sk-or-1', 'sk-proj-1', 'AIza1', 'gsk_1', 'sk-1', 'hm'].map(guessProvider), ['anthropic', 'openrouter', 'openai', 'gemini', 'groq', null, null])
  const levels = ['low', 'high', 'ultra'].map(effort => ({ effort }))
  assert.deepEqual(listModels('chatgpt', { models: [{ slug: 'a', display_name: 'A', visibility: 'list', context_window: 9, supported_reasoning_levels: levels, default_reasoning_level: 'high' }, { slug: 'b', visibility: 'hide' }] }),
    [{ id: 'a', label: 'A', sees: true, context: 9, efforts: ['low', 'high'], effort: 'high' }])
  const gemini = listModels('gemini', { data: [{ id: 'models/gemini-3-pro' }, { id: 'models/gemini-flash-latest' }, { id: 'models/gemini-3-image' }] })
  assert.deepEqual(gemini.map(({ id, effort }) => [id, effort]), [['gemini-3-pro', 'medium'], ['gemini-flash-latest', 'medium']])
})

// --- wire formats

const events = (...list) => new Response(list.map(event => `data: ${JSON.stringify(event)}\r\n\r\n`).join(''))
async function ask(status, response, transcript = [{ role: 'user', text: 'hi' }]) {
  let body
  const llm = { status: () => ({ id: 'x', ...status }), request: async sent => { body = sent; if (!response.ok) throw await refusal(response, 'Test'); return response } }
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

test('pictures reach the model in every format', async () => {
  const image = 'data:image/jpeg;base64,QUJD'
  const calls = ['a', 'b'].map(id => ({ id, name: 'use', args: '{}' }))
  const transcript = [{ role: 'user', text: 'hi' }, { role: 'assistant', text: '', calls }, { role: 'tool', id: 'a', name: 'use', text: 'one', image }, { role: 'tool', id: 'b', name: 'use', text: 'two' }]
  const sent = async wire => {
    let body
    const llm = { status: () => ({ id: 'x', provider: 'x', wire }), request: async given => { body = given; throw new Error('enough') } }
    try { for await (const _ of stream({ llm, model: 'm', system: 's', tools: [], transcript })); } catch {}
    return body
  }
  assert.deepEqual((await sent('responses')).input.at(-2).output, [{ type: 'input_text', text: 'one' }, { type: 'input_image', image_url: image }])
  assert.deepEqual((await sent('messages')).messages.at(-1).content[0].content[1], { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: 'QUJD' } })
  const { messages } = await sent('chat')
  assert.deepEqual(messages.slice(-3).map(({ role }) => role), ['tool', 'tool', 'user'], 'results stay together')
  assert.equal(messages.at(-1).content[1].image_url.url, image)
})

test('interrupted calls get a result', () => {
  const calls = [{ id: '1', name: 'a' }, { id: '2', name: 'b' }]
  const fixed = repair([{ role: 'assistant', calls }, { role: 'tool', id: '1', name: 'a', text: 'x' }])
  assert.deepEqual(fixed.filter(entry => entry.role === 'tool').map(entry => entry.id).sort(), ['1', '2'])
})

test('the manifest lists every file of the seed', async () => {
  const at = path => new URL(`../${path}`, import.meta.url)
  const manifest = JSON.parse(await readFile(at('seed/manifest.json')))
  assert.deepEqual([...manifest].sort(), (await readdir(at('seed/app'))).map(name => `app/${name}`).sort())
})

test('errors of every provider are readable', async () => {
  // As answered to a wrong key on 26 December 2026.
  const bodies = [{ error: { message: 'no' } }, [{ error: { code: 400, message: 'no' } }], { detail: 'no' }, { code: 'invalid-argument', error: 'no' }, { message: 'no' }]
  for (const body of bodies) await assert.rejects(ask({ wire: 'chat' }, json(body, 400)), { message: 'Test said: no', status: 400 })
})

test('models that cannot chat are left out, whatever the list looks like', () => {
  const ids = (provider, body) => listModels(provider, body).map(({ id, context }) => [id, context])
  assert.deepEqual(ids('groq', { data: [{ id: 'whisper-1' }, { id: 'allam', supported_features: ['json_mode'] }, { id: 'qwen', context_window: 9, supported_features: ['tools'] }] }), [['qwen', 9]])
  assert.deepEqual(ids('mistral', { data: [{ id: 'mistral-embed', capabilities: { function_calling: false } }, { id: 'large', max_context_length: 9, capabilities: { function_calling: true } }] }), [['large', 9]])
  assert.deepEqual(ids('together', [{ id: 'flux', type: 'image' }, { id: 'llama', type: 'chat', context_length: 9 }]), [['llama', 9]])
  assert.deepEqual(ids('xai', { data: [{ id: 'grok-9', object: 'model' }, { id: 'grok-imagine-image' }] }), [['grok-9', undefined]])
})

test('effort levels are read from every list that has them', () => {
  const first = (provider, model) => { const [{ efforts, effort }] = listModels(provider, { data: [{ id: 'm', ...model }] }); return [efforts, effort] }
  assert.deepEqual(first('deepseek', { effort: { supported_levels: ['low', 'high', 'max'], default_level: 'high' } }), [['low', 'high', 'max'], 'high'])
  assert.deepEqual(first('mistral', { reasoning_efforts: ['none', 'high'] }), [['high'], 'high'])
  assert.deepEqual(first('groq', { id: 'openai/gpt-oss-20b' }), [['low', 'medium', 'high'], 'medium'])
  assert.deepEqual(first('groq', {}), [[], null])
  assert.deepEqual(first('anthropic', { capabilities: { effort: { low: { supported: true }, high: { supported: true } }, thinking: { types: { adaptive: { supported: true } } } } }), [['low', 'high'], 'high'])
})

test('Mistral thinks in parts', async () => {
  const { message } = await ask({ wire: 'chat' }, events({ choices: [{ delta: { content: [{ type: 'thinking', thinking: [{ type: 'text', text: 'hm' }] }] } }] }, { choices: [{ delta: { content: 'oui' }, finish_reason: 'stop' }] }))
  assert.equal(message.text, 'oui')
})

test('DeepSeek gets its thinking back', async () => {
  const { message } = await ask({ wire: 'chat', provider: 'deepseek' }, events({ choices: [{ delta: { reasoning_content: 'hm', content: 'a' }, finish_reason: 'stop' }] }))
  assert.equal(message.raw.items[0].reasoning_content, 'hm')
})

// --- compaction

const words = (count, word = 'word') => `${word} `.repeat(count * 4 / (word.length + 1)).trim() // about `count` tokens
const said = (text, more) => ({ role: 'assistant', text, calls: [], ...more })
/** A model that answers from a list. Strings are text; functions make the whole response. */
function scripted(...answers) {
  const bodies = []
  return { bodies, status: () => ({ wire: 'chat', provider: 'custom', id: 'x' }), request: async body => {
    bodies.push(body)
    const next = answers.shift()
    const response = typeof next === 'function' ? next() : events({ choices: [{ delta: { content: next }, finish_reason: 'stop' }] })
    if (!response.ok) throw await refusal(response, 'Test')
    return response
  } }
}
const SUMMARY = 'Goal: a fox. Next: draw the tail.'

test('the cut never separates a step from its result', () => {
  const calls = [{ id: '1', name: 'read', args: '{}' }]
  const transcript = [{ role: 'user', text: words(100) }, said('', { calls }), { role: 'tool', id: '1', name: 'read', text: words(500) }, { role: 'user', text: words(10) }]
  assert.equal(cutPoint(transcript, 5), 3)
  assert.equal(cutPoint(transcript, 200), 3)
  assert.equal(cutPoint(transcript.slice(0, 3), 200), 1)
  assert.equal(cutPoint(transcript, 5000), -1)
})

test('compacting keeps the end, lists changed files and builds on the last summary', async () => {
  const edit = { calls: [{ id: '1', name: 'edit', args: '{"path":"app/fox.js"}' }], usage: { input: 9000, cached: 0, output: 0 } }
  const chat = { transcript: [{ role: 'user', text: words(3000, 'old') }, said('', edit), { role: 'tool', id: '1', name: 'edit', text: 'ok' }, { role: 'user', text: words(2500, 'new') }, said('sure', { usage: edit.usage })] }
  const llm = scripted(SUMMARY, `${SUMMARY} Again.`)
  assert.equal(await compact({ chat, llm, model: 'm', window: 8000 }), true)
  assert.deepEqual(chat.transcript.map(({ role }) => role), ['user', 'assistant', 'tool', 'summary', 'user', 'assistant'])
  assert.equal(chat.transcript[3].text, `${SUMMARY}\n\nFiles changed: app/fox.js`)
  assert.deepEqual(visible(chat.transcript).map(({ role }) => role), ['user', 'user', 'assistant'])
  assert.ok(contextSize(chat.transcript) < 3000, 'old counts must not be believed')
  assert.equal(llm.bodies[0].tools, undefined)
  assert.equal(llm.bodies[0].messages.length, 2)

  chat.transcript.push({ role: 'user', text: words(3000, 'newer') })
  await compact({ chat, llm, model: 'm', window: 8000 })
  assert.match(llm.bodies[1].messages[1].content, /summary-so-far>\nGoal: a fox/)
  assert.doesNotMatch(llm.bodies[1].messages[1].content, /old old/)
  assert.match(chat.transcript.findLast(({ role }) => role === 'summary').text, /Again\.\n\nFiles changed: app\/fox\.js$/)
})

test('a chat far over the limit is read in pieces, and a failed summary changes nothing', async () => {
  const chat = { transcript: [...Array.from({ length: 6 }, (_, i) => ({ role: 'user', text: words(3000, `part${i}`) })), said('ok')] }
  const llm = scripted(...Array(9).fill(SUMMARY))
  await compact({ chat, llm, model: 'm', window: 8000 })
  assert.ok(llm.bodies.length > 1)
  assert.ok(llm.bodies.every(body => JSON.stringify(body).length / 4 < 8000))
  const same = { transcript: [{ role: 'user', text: words(3000) }, { role: 'user', text: words(3000) }] }
  await assert.rejects(compact({ chat: same, llm: scripted(''), model: 'm', window: 8000 }), /no summary/)
  assert.equal(same.transcript.length, 2)
})

test('the agent compacts before the limit, and once more if it is refused', async () => {
  const go = async (llm, transcript, window) => {
    const chat = { transcript, queue: ['go on'], resume: false }
    await run({ chat, llm, model: 'm', window, system: 's', tools: [], context: {}, save: async () => {}, on: {} })
    return chat.transcript
  }
  const long = () => [{ role: 'user', text: words(4000) }, said(words(3000))]
  const before = await go(scripted(SUMMARY, 'fine'), long(), 8000)
  assert.deepEqual(before.map(({ role }) => role), ['user', 'summary', 'assistant', 'user', 'assistant'])

  const refuse = () => json({ error: { message: "This model's maximum context length is 8000 tokens", code: 'context_length_exceeded' } }, 400)
  const after = await go(scripted(refuse, SUMMARY, 'fine'), long().map(entry => ({ ...entry, text: entry.text.repeat(8) })), undefined)
  assert.equal(after.at(-1).text, 'fine')
  assert.equal(after.filter(({ role }) => role === 'summary').length, 1)
  await assert.rejects(go(scripted(refuse, SUMMARY, refuse), long().map(entry => ({ ...entry, text: entry.text.repeat(8) })), undefined), /maximum context length/)
  for (const text of ['prompt is too long: 213462 tokens > 200000 maximum', 'Your input exceeds the context window of this model', 'The input token count (1196265) exceeds the maximum number of tokens allowed']) assert.match(text, TOO_LONG)
  assert.doesNotMatch('Rate limit reached', TOO_LONG)
})

test('Markdown from models that insist on it', () => {
  assert.equal(fromMarkdown('`a<b` is **big**, see [x](https://x.y/)'), '<p><code>a&lt;b</code> is <strong>big</strong>, see <a href="https://x.y/">x</a></p>')
  assert.equal(fromMarkdown('# Hi\nText:\n- one\n- two\n\n1. first'), '<h3>Hi</h3><p>Text:</p><ul><li>one</li><li>two</li></ul><ol><li>first</li></ol>')
  assert.equal(fromMarkdown('Code:\n```js\nif (a < b) {}\n```\nend'), '<p>Code:</p><pre><code class="language-js">if (a &lt; b) {}\n</code></pre><p>end</p>')
  assert.equal(fromMarkdown('```js\nconst cut ='), '<pre><code class="language-js">const cut =</code></pre>')
})

test('a plan with a small allowance is respected, and a busy provider waited for', async () => {
  // As answered by Groq's free plan.
  const small = () => json({ error: { message: 'Request too large for model `x` on tokens per minute (TPM): Limit 8000, Requested 9293, please reduce your message size and try again.', code: 'rate_limit_exceeded' } }, 413)
  const busy = () => json({ error: { message: 'Rate limit reached on tokens per minute (TPM): Limit 8000, Used 7000, Requested 2000. Please try again in 0.4s.' } }, 429)
  const llm = scripted(small, SUMMARY, busy, 'fine')
  const states = []
  const chat = { transcript: [{ role: 'user', text: words(5000) }, said(words(2500))], queue: ['go on'], resume: false }
  await run({ chat, llm, model: 'm', window: 131072, system: 's', tools: [], context: {}, save: async () => {}, on: { state: (state, detail) => states.push(detail) } })
  assert.equal(chat.transcript.at(-1).text, 'fine')
  assert.equal(chat.transcript.filter(({ role }) => role === 'summary').length, 1)
  assert.ok(JSON.stringify(llm.bodies[1]).length / 4 < 8000, 'the summary has to fit too')
  assert.ok(states.includes('(it is busy, trying again in 2s)'))
})
