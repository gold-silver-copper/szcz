// Three wire formats behind one stream. Transcript entries are
//   { role: 'user', text }
//   { role: 'assistant', text, calls: [{ id, name, args }], raw: { from, items } }
//   { role: 'tool', id, name, text, ms, error }
// An assistant entry may have `usage`: { input, output, cached } in tokens, `input` without `cached`.
// `raw` is what the provider sent, replayed exactly to the same model so that
// reasoning and signatures survive. Other models get the plain form.

const NAMESPACE = 'szcz'

/** The JSON of every `data:` line. No provider spreads one over several lines. */
export async function* sse(body) {
  const reader = body.getReader()
  const decoder = new TextDecoder()
  let buffer = ''
  try {
    while (true) {
      const { done, value } = await reader.read()
      buffer += done ? '\n' : decoder.decode(value, { stream: true })
      const lines = buffer.split('\n')
      buffer = lines.pop()
      for (const line of lines) {
        const data = line.startsWith('data:') ? line.slice(5).trim() : ''
        if (data === '[DONE]') return
        if (data) yield JSON.parse(data)
      }
      if (done) return
    }
  } finally { reader.cancel().catch(() => {}) }
}

const failure = (error, message = 'The model failed') => Object.assign(new Error(error?.message ?? message), { code: error?.code ?? error?.type })
const cutOff = () => failure(null, 'The reply was cut off before it finished. Ask for it in smaller steps.')

/** The arguments of a tool call, or nothing if they are not whole. */
export const parseArgs = args => { try { return JSON.parse(args || '{}') } catch { return {} } }

/** Yields `{ thinking }`, `{ text }` and `{ code }` (a piece of a tool call) as they come, then `{ message }` once, when the reply is complete. */
export async function* stream({ llm, model, effort, system, tools, transcript, signal, onWait }) {
  const { wire, provider, id } = llm.status()
  const from = `${id}:${model}`
  const { build, read } = { responses, chat, messages }[wire]
  const response = await send(llm, build({ model, effort, system, tools, transcript, from, provider }), signal, onWait)
  const message = { role: 'assistant', text: '', calls: [], raw: { from, items: [] } }
  for await (const part of read(sse(response.body), message)) { message.text += part.text ?? ''; yield part }
  yield { message }
}

/** How many seconds a busy provider asks us to wait, if it says so and it is worth it. */
function pause({ status, message }) {
  const [, minutes = 0, seconds] = /(?:try again|retry) (?:in|after) (?:(\d+)m)?([\d.]+) ?s/i.exec(message) ?? []
  const wait = Math.ceil(minutes * 60 + Number(seconds)) + 1
  return status === 429 && wait <= 90 ? wait : 0
}

async function send(llm, body, signal, onWait) {
  for (let attempt = 0; ; attempt++) {
    try { return await llm.request(body, signal) } catch (error) {
      const wait = pause(error) || ([500, 502, 503, 529].includes(error.status) ? 2 ** attempt : 0)
      if (attempt === 2 || !wait) throw error
      for (let left = wait; left > 0; left--) {
        onWait?.(left)
        await new Promise(resolve => setTimeout(resolve, 1000))
        signal?.throwIfAborted()
      }
    }
  }
}

const replay = (entry, from) => entry.raw?.from === from && entry.raw.items.length ? entry.raw.items : null
const tokens = (all, output, cached) => ({ input: (all ?? 0) - (cached ?? 0), output: output ?? 0, cached: cached ?? 0 })

const responses = {
  build({ model, effort, system, tools, transcript, from, provider }) {
    const functions = tools.map(({ name, description, parameters }) => ({ type: 'function', name, description, parameters, strict: false }))
    // ChatGPT plan requests must group their functions in a namespace.
    const grouped = provider === 'chatgpt'
    return {
      model, instructions: system, store: false, stream: true,
      // With a plain key, summaries need a verified organisation.
      ...effort && { reasoning: { effort, ...grouped && { summary: 'auto' } } },
      ...tools.length && { tools: grouped ? [{ type: 'namespace', name: NAMESPACE, description: 'Read, change and run the code of this web page.', tools: functions }] : functions },
      input: transcript.flatMap(entry => {
        if (entry.role === 'user') return { role: 'user', content: entry.text }
        if (entry.role === 'tool') return { type: 'function_call_output', call_id: entry.id, output: entry.image ? [{ type: 'input_text', text: entry.text }, { type: 'input_image', image_url: entry.image }] : entry.text }
        return replay(entry, from) ?? [
          ...entry.text ? [{ role: 'assistant', content: entry.text }] : [],
          ...entry.calls.map(({ id, name, args }) => ({ type: 'function_call', call_id: id, name, arguments: args, ...grouped && { namespace: NAMESPACE } })),
        ]
      }),
    }
  },
  async* read(events, message) {
    for await (const event of events) {
      if (event.type === 'response.output_text.delta' || event.type === 'response.refusal.delta') yield { text: event.delta }
      else if (event.type === 'response.reasoning_summary_text.delta') yield { thinking: event.delta }
      else if (event.type === 'response.reasoning_summary_part.added' && event.summary_index) yield { thinking: '\n\n' }
      else if (event.type === 'response.function_call_arguments.delta') yield { code: event.delta }
      else if (event.type === 'response.output_item.done') {
        message.raw.items.push(event.item)
        if (event.item.type === 'function_call') message.calls.push({ id: event.item.call_id, name: event.item.name, args: event.item.arguments })
      } else if (event.type === 'response.completed') {
        const used = event.response?.usage
        if (used) message.usage = tokens(used.input_tokens, used.output_tokens, used.input_tokens_details?.cached_tokens)
        return
      } else if (event.type === 'response.incomplete') throw cutOff()
      else if (event.type === 'response.failed') throw failure(event.response?.error)
      else if (event.type === 'error') throw failure(event.error ?? event)
    }
    throw cutOff()
  },
}

/** Tool results hold only text in this format, so their pictures follow in a message of their own. */
function shown(transcript, end) {
  const start = transcript.findLastIndex((entry, i) => i <= end && entry.role !== 'tool') + 1
  const images = transcript.slice(start, end + 1).filter(({ image }) => image)
  return images.length ? [{ role: 'user', content: [{ type: 'text', text: 'What it looks like:' }, ...images.map(({ image }) => ({ type: 'image_url', image_url: { url: image } }))] }] : []
}

const chat = {
  build({ model, effort, system, tools, transcript, from, provider }) {
    return {
      model, stream: true,
      ...effort && (provider === 'openrouter' ? { reasoning: { effort } } : { reasoning_effort: effort }),
      ...provider !== 'custom' && { stream_options: { include_usage: true } }, // unknown servers may refuse it
      ...tools.length && { tools: tools.map(({ name, description, parameters }) => ({ type: 'function', function: { name, description, parameters } })) },
      messages: [{ role: 'system', content: system }, ...transcript.flatMap((entry, i) => {
        if (entry.role === 'user') return { role: 'user', content: entry.text }
        if (entry.role === 'tool') return [{ role: 'tool', tool_call_id: entry.id, content: entry.text }, ...transcript[i + 1]?.role === 'tool' ? [] : shown(transcript, i)]
        return replay(entry, from) ?? {
          role: 'assistant', content: entry.text || null,
          ...provider === 'deepseek' && { reasoning_content: '' }, // it insists on the field
          ...entry.calls.length && { tool_calls: entry.calls.map(({ id, name, args }) => ({ id, type: 'function', function: { name, arguments: args } })) },
        }
      })],
    }
  },
  async* read(events, message) {
    const calls = []
    const reasoning = []
    let finish = null
    let text = ''
    let thoughts = ''
    for await (const event of events) {
      if (event.error) throw failure(event.error)
      if (event.usage) message.usage = tokens(event.usage.prompt_tokens, event.usage.completion_tokens, event.usage.prompt_tokens_details?.cached_tokens)
      const choice = event.choices?.[0]
      if (!choice) continue
      const delta = choice.delta ?? {}
      // Mistral sends thinking as a list of parts in place of the text.
      for (const part of Array.isArray(delta.content) ? delta.content : [{ text: delta.content }]) {
        if (part.thinking) yield { thinking: [part.thinking].flat().map(piece => piece.text ?? piece).join('') }
        else if (part.text) { text += part.text; yield { text: part.text } }
      }
      const thinking = delta.reasoning ?? delta.reasoning_content
      thoughts += delta.reasoning_content ?? ''
      if (thinking) yield { thinking }
      for (const part of delta.reasoning_details ?? []) mergeReasoning(reasoning, part)
      for (const part of delta.tool_calls ?? []) {
        // Some servers give parallel calls the same index, or none at all.
        let call = calls.findLast(known => known.index === (part.index ?? 0))
        if (!call || (part.id && call.wire.id && part.id !== call.wire.id)) {
          call = { index: part.index ?? 0, wire: { id: '', type: 'function', function: { name: '', arguments: '' } } }
          calls.push(call)
        }
        const { id, index: _, function: fn, type, ...extra } = part
        if (id) call.wire.id = id
        if (fn?.name && !call.wire.function.name) call.wire.function.name = fn.name
        call.wire.function.arguments += fn?.arguments ?? ''
        yield { code: fn?.arguments ?? '' }
        Object.assign(call.wire, extra) // Gemini puts its thought signature here
      }
      finish = choice.finish_reason ?? finish
    }
    if (!finish || finish === 'length') throw cutOff()
    const wires = calls.map(call => call.wire)
    for (const wire of wires) wire.id ||= crypto.randomUUID()
    message.calls = wires.map(wire => ({ id: wire.id, name: wire.function.name, args: wire.function.arguments }))
    message.raw.items = [{ role: 'assistant', content: text || null, ...wires.length && { tool_calls: wires }, ...reasoning.length && { reasoning_details: reasoning }, ...thoughts && { reasoning_content: thoughts } }]
  },
}

function mergeReasoning(all, part) {
  const last = all.at(-1)
  if (!last || last.type !== part.type || last.index !== part.index) return all.push({ ...part })
  for (const [key, value] of Object.entries(part)) {
    last[key] = ['text', 'summary', 'data'].includes(key) && typeof last[key] === 'string' ? last[key] + (value ?? '') : value ?? last[key]
  }
}

const messages = {
  build({ model, effort, system, tools, transcript, from }) {
    const turns = []
    const add = (role, content) => {
      if (!content.length) return
      if (turns.at(-1)?.role === role) turns.at(-1).content.push(...content)
      else turns.push({ role, content: [...content] })
    }
    for (const entry of transcript) {
      if (entry.role === 'user') add('user', [{ type: 'text', text: entry.text }])
      else if (entry.role === 'tool') add('user', [{ type: 'tool_result', tool_use_id: entry.id, content: entry.image ? [{ type: 'text', text: entry.text }, { type: 'image', source: { type: 'base64', media_type: 'image/jpeg', data: entry.image.split(',')[1] } }] : entry.text || '(empty)' }])
      else add('assistant', replay(entry, from) ?? [
        ...entry.text ? [{ type: 'text', text: entry.text }] : [],
        ...entry.calls.map(({ id, name, args }) => ({ type: 'tool_use', id, name, input: parseArgs(args) })),
      ])
    }
    const last = turns.at(-1)?.content
    if (last) last[last.length - 1] = { ...last.at(-1), cache_control: { type: 'ephemeral' } }
    return {
      model, max_tokens: effort ? 32000 : 16000, stream: true,
      ...effort && { thinking: { type: 'adaptive', display: 'summarized' }, output_config: { effort } },
      system: [{ type: 'text', text: system, cache_control: { type: 'ephemeral' } }],
      ...tools.length && { tools: tools.map(({ name, description, parameters }) => ({ name, description, input_schema: parameters })) },
      messages: turns,
    }
  },
  async* read(events, message) {
    const blocks = []
    let stop = null
    let ended = false
    for await (const event of events) {
      if (event.type === 'error') throw failure(event.error)
      const used = event.message?.usage ?? event.usage
      if (used) message.usage = { ...message.usage, ...used.input_tokens != null && { input: used.input_tokens + (used.cache_creation_input_tokens ?? 0), cached: used.cache_read_input_tokens ?? 0 }, output: used.output_tokens ?? 0 }
      if (event.type === 'content_block_start') {
        blocks[event.index] = { ...event.content_block }
        if (event.content_block.type === 'tool_use') blocks[event.index].input = ''
      }
      if (event.type === 'content_block_delta') {
        const { delta } = event
        const block = blocks[event.index]
        if (delta.type === 'text_delta') { block.text += delta.text; yield { text: delta.text } }
        if (delta.type === 'thinking_delta') { block.thinking += delta.thinking; yield { thinking: delta.thinking } }
        if (delta.type === 'signature_delta') block.signature = (block.signature ?? '') + delta.signature
        if (delta.type === 'input_json_delta') { block.input += delta.partial_json; yield { code: delta.partial_json } }
      }
      if (event.type === 'message_delta') stop = event.delta.stop_reason ?? stop
      if (event.type === 'message_stop') { ended = true; break }
    }
    if (!ended || stop === 'max_tokens') throw cutOff()
    for (const block of blocks) {
      if (block.type !== 'tool_use') continue
      const args = block.input || '{}'
      message.calls.push({ id: block.id, name: block.name, args })
      block.input = parseArgs(args)
    }
    message.raw.items = blocks.filter(block => block.type !== 'text' || block.text)
  },
}
