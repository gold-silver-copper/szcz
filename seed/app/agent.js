import { stream } from './ai.js'
import { compact, isFull, measure, statedLimit, TOO_LONG, visible, WINDOW } from './compact.js'

/** Gives every tool call a result, so an interrupted chat can go on. */
export function repair(transcript) {
  const answered = new Set(transcript.filter(entry => entry.role === 'tool').map(entry => entry.id))
  return transcript.flatMap(entry => entry.role !== 'assistant' ? [entry] : [entry,
    ...entry.calls.filter(call => !answered.has(call.id)).map(({ id, name }) => ({ role: 'tool', id, name, text: 'Interrupted before it finished.' }))])
}

/** Only the latest pictures go to the model, if it can see at all. */
const lookBack = (transcript, sees) => {
  const kept = sees ? transcript.filter(({ image }) => image).slice(-2) : []
  return transcript.map(entry => entry.image && !kept.includes(entry) ? { ...entry, image: null, text: `${entry.text}\n(${sees ? 'The picture is gone; look again if you need one.' : 'This model cannot see pictures.'})` } : entry)
}

/**
 * Runs until the model stops calling tools. `chat` is `{ transcript, queue, resume }`
 * and is saved as it grows. A tool may return `{ text, after }`: `after` replaces
 * this page, so everything is saved first and the next page resumes the chat.
 */
export async function run({ chat, llm, model, effort, sees, window = WINDOW, system, tools, context, signal, save, on, maxTurns = 60 }) {
  chat.resume = false
  chat.transcript = repair(chat.transcript)
  await save() // first, so that a crash here cannot resume again and again
  const add = async entry => { chat.transcript.push(entry); on.entry?.(entry); await save() }

  const overhead = measure(system + JSON.stringify(tools))
  const onWait = seconds => on.state?.('waiting', `(it is busy, trying again in ${seconds}s)`)
  const shrink = async () => {
    on.state?.('writing', 'a summary of the earlier messages')
    const done = await compact({ chat, llm, model, window, signal, onWait })
    if (done) { await save(); on.redraw?.() }
    return done
  }
  let refused = false // the last request was too long

  for (let turn = 0; turn < maxTurns; turn++) {
    while (chat.queue.length) await add({ role: 'user', text: chat.queue.shift() })
    if (isFull(chat.transcript, window, overhead)) await shrink()
    let message
    let partial = ''
    let thought = ''
    let written = 0
    let [began, thoughtFor] = [performance.now(), 0]
    on.state?.('waiting')
    try {
      for await (const part of stream({ llm, model, effort, system, tools, transcript: lookBack(visible(chat.transcript), sees), signal, onWait })) {
        if (part.message) message = part.message
        else if (part.thinking) { thought += part.thinking; on.state?.('thinking'); on.thinking?.(part.thinking) }
        else {
          thoughtFor ||= performance.now() - began
          if (part.text) { partial += part.text; on.state?.('writing'); on.writing?.(part.text) }
          else if (part.code != null) { written += part.code.length; on.state?.('coding', written > 200 ? `(${written.toLocaleString()} characters)` : '') }
        }
      }
    } catch (error) {
      if (!refused && !partial && TOO_LONG.test(`${error.code} ${error.message}`)) {
        refused = true
        window = Math.min(window, statedLimit(error.message) ?? window)
        if (await shrink()) continue
      }
      if (partial) await add({ role: 'assistant', text: partial, calls: [], stopped: true })
      throw error
    }
    refused = false
    if (thought.trim()) message.thought = { text: thought.trim(), ms: Math.round(thoughtFor || performance.now() - began) }
    await add(message)
    if (!message.calls.length) {
      if (chat.queue.length) continue
      return
    }

    let after = null
    for (const call of message.calls) {
      const entry = { role: 'tool', id: call.id, name: call.name }
      if (after) entry.text = 'Skipped: the page is being replaced by the new version. Call this again.'
      else {
        signal?.throwIfAborted()
        on.running?.(call.id)
        on.state?.('working', call.name)
        const started = performance.now()
        const result = await runTool(tools, call, { ...context, signal })
        entry.text = result.text
        entry.ms = Math.round(performance.now() - started)
        if (result.error) entry.error = true
        if (result.image) entry.image = result.image
        after = result.after ?? null
      }
      await add(entry)
    }
    if (after) {
      signal?.throwIfAborted()
      chat.resume = true
      await save()
      try { return await after() } catch (error) {
        chat.resume = false
        await add({ role: 'user', text: `[kernel] The new version did not go live: ${error.message}` })
      }
    }
  }
  throw new Error(`Stopped after ${maxTurns} steps. Send a message to continue.`)
}

async function runTool(tools, { name, args }, context) {
  const tool = tools.find(candidate => candidate.name === name)
  if (!tool) return { text: `Error: there is no tool called ${name}`, error: true }
  try {
    const result = await tool.run(JSON.parse(args || '{}'), context)
    return typeof result === 'string' ? { text: result } : result
  } catch (error) {
    if (context.signal?.aborted) throw context.signal.reason
    // Your own code's errors need the place; for the other tools it is noise.
    return { text: name === 'js' ? String(error?.stack || error) : `Error: ${error?.message ?? error}`, error: true }
  }
}
