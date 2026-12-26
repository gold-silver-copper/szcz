// Before a version goes live it has to hold a conversation. The kernel types a
// message, and plays the model in the language of the provider in use: it asks
// for a tool first, if it can, and then says a word that has to appear on the page.
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const READ = { name: 'read', args: '{"path":"app/index.html"}' }
const CALL = {
  responses: () => [
    { type: 'response.output_item.done', item: { type: 'function_call', call_id: 'rehearsal', name: READ.name, arguments: READ.args } },
    { type: 'response.completed' },
  ],
  chat: () => [{ choices: [{ delta: { tool_calls: [{ index: 0, id: 'rehearsal', function: { name: READ.name, arguments: READ.args } }] }, finish_reason: 'tool_calls' }] }],
  messages: () => [
    { type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'rehearsal', name: READ.name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: READ.args } },
    { type: 'message_delta', delta: { stop_reason: 'tool_use' } }, { type: 'message_stop' },
  ],
}
const SAY = {
  responses: text => [
    { type: 'response.output_text.delta', delta: text },
    { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } },
    { type: 'response.completed' },
  ],
  chat: text => [{ choices: [{ delta: { content: text }, finish_reason: 'stop' }] }],
  messages: text => [
    { type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } },
    { type: 'content_block_delta', index: 0, delta: { type: 'text_delta', text } },
    { type: 'message_delta', delta: { stop_reason: 'end_turn' } }, { type: 'message_stop' },
  ],
}

/** What a page that is being tested gets as `kernel.llm`. `status` is that of the account in use, if there is one. */
export function playModel(status) {
  const word = `rehearsal-${crypto.randomUUID().slice(0, 8)}`
  const { wire = 'chat', provider = 'custom', id = 'rehearsal' } = status
  const model = { id: 'rehearsal', label: 'Rehearsal', efforts: [], effort: null, context: 1e6 }
  const play = {
    word, requests: 0,
    llm: {
      status: () => ({ ...status, signedIn: true, wire, provider, id }),
      models: async () => ({ models: [model], selected: model, effort: null }),
      choose() {},
      async request(body) {
        await sleep(10) // a version that never stops asking must not freeze the page
        if (play.requests > 9) throw new Error('The rehearsal is over')
        const useTool = !play.requests++ && JSON.stringify(body.tools ?? '').includes(`"${READ.name}"`)
        const events = useTool ? CALL[wire]() : SAY[wire](`<p>${word}</p>`)
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
      },
    },
  }
  return play
}

/** Types into `box` and waits for the answer. Returns null, or what went wrong. */
export async function rehearse(play, frame, box, ms) {
  const { Event, KeyboardEvent } = frame.contentWindow
  if ('value' in box) box.value = 'Hello'
  else box.textContent = 'Hello'
  box.dispatchEvent(new Event('input', { bubbles: true }))
  box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
  await sleep(200)
  if (!play.requests) box.form?.requestSubmit() // it may want a button
  const shown = () => frame.contentDocument?.body?.innerText ?? ''
  for (const end = performance.now() + ms; performance.now() < end; await sleep(30)) if (shown().includes(play.word)) return null
  return `It starts, but cannot hold a conversation. A message was typed into the text box and sent with Enter, and ${
    play.requests ? `the model was asked ${play.requests === 1 ? 'once' : `${play.requests} times`}, but its answer never appeared` : 'the model was never asked'}. The page ended with:\n${shown().trim().slice(-400)}`
}
