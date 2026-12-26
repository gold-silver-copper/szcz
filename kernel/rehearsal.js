// Before a version goes live it has to hold a conversation. The kernel types a
// message, and plays the model in the language of the provider in use: it asks
// for a tool first, if it can, and then says a word that has to appear on the page.
export const sleep = ms => new Promise(resolve => setTimeout(resolve, ms))
const [id, name, args] = ['rehearsal', 'js', '{"note":"Rehearsal","code":"return 6 * 7"}']
/** What each format sends for a text, or for a call of the js tool if there is none. */
const REPLY = {
  responses: text => [
    ...text ? [{ type: 'response.output_text.delta', delta: text }] : [],
    { type: 'response.output_item.done', item: text ? { type: 'message', role: 'assistant', content: [{ type: 'output_text', text }] } : { type: 'function_call', call_id: id, name, arguments: args } },
    { type: 'response.completed' },
  ],
  chat: text => [{ choices: [text
    ? { delta: { content: text }, finish_reason: 'stop' }
    : { delta: { tool_calls: [{ index: 0, id, function: { name, arguments: args } }] }, finish_reason: 'tool_calls' }] }],
  messages: text => [
    { type: 'content_block_start', index: 0, content_block: text ? { type: 'text', text: '' } : { type: 'tool_use', id, name, input: {} } },
    { type: 'content_block_delta', index: 0, delta: text ? { type: 'text_delta', text } : { type: 'input_json_delta', partial_json: args } },
    { type: 'message_delta', delta: { stop_reason: text ? 'end_turn' : 'tool_use' } },
    { type: 'message_stop' },
  ],
}

/** What a page that is being tested gets as `kernel.llm`. `account` is the status of the one in use, if there is one. */
export function playModel(account) {
  const status = { wire: 'chat', provider: 'custom', id, ...account, signedIn: true }
  const model = { id, label: 'Rehearsal', efforts: [], effort: null, context: 1e6 }
  const play = {
    word: `rehearsal-${crypto.randomUUID().slice(0, 8)}`,
    requests: 0,
    llm: {
      status: () => status,
      models: async () => ({ models: [model], selected: model, effort: null }),
      choose() {},
      async request(body) {
        await sleep(10) // a version that never stops asking must not freeze the page
        if (play.requests > 9) throw new Error('The rehearsal is over')
        const useTool = !play.requests++ && JSON.stringify(body.tools ?? '').includes(`"${name}"`)
        const events = REPLY[status.wire](useTool ? '' : `<p>${play.word}</p>`)
        return new Response(events.map(event => `data: ${JSON.stringify(event)}\n\n`).join(''), { headers: { 'content-type': 'text/event-stream' } })
      },
    },
  }
  return play
}

/** Types into the page and waits for the answer. Returns null, or what went wrong. */
export async function rehearse({ el, play }, ms) {
  const { contentDocument: page, contentWindow: { Event, KeyboardEvent } } = el
  const boxes = [...page.querySelectorAll('textarea, input, [contenteditable]')].filter(box => {
    const { width, height } = box.getBoundingClientRect()
    return !box.disabled && width > 20 && height > 5
  })
  if (!boxes.length) return 'There is no visible text box left, so nobody could talk to you any more'
  const fill = box => {
    if (box.localName === 'select') box.value = [...box.options].find(({ value, disabled }) => value && !disabled)?.value ?? box.value
    else if (/^(radio|checkbox)$/.test(box.type)) box.checked = true
    else box['value' in box ? 'value' : 'textContent'] = 'Hello'
    for (const name of ['input', 'change']) box.dispatchEvent(new Event(name, { bubbles: true }))
  }
  const enter = box => {
    for (const other of box.form?.elements ?? []) if (other !== box && other.required && !other.validity.valid) fill(other)
    fill(box)
    box.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', code: 'Enter', keyCode: 13, bubbles: true, cancelable: true }))
  }
  // Not every box is for messages. If Enter does nothing in any of them, one may want its button.
  for (const send of [enter, box => box.form?.requestSubmit()]) for (const box of boxes) if (!play.requests) { send(box); await sleep(200) }
  const shown = () => el.contentDocument?.body?.innerText ?? ''
  for (const end = performance.now() + ms; performance.now() < end; await sleep(30)) if (shown().includes(play.word)) return null
  return `It starts, but cannot hold a conversation. A message was typed into each visible text box and sent with Enter, and ${
    play.requests ? `the model was asked ${play.requests === 1 ? 'once' : `${play.requests} times`}, but its answer never appeared` : 'the model was never asked'}. The page ended with:\n${shown().trim().slice(-400)}`
}
