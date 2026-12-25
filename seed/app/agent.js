import { stream } from './ai.js'

/** Gives every tool call a result, so an interrupted chat can go on. */
export function repair(transcript) {
  const answered = new Set(transcript.filter(entry => entry.role === 'tool').map(entry => entry.id))
  return transcript.flatMap(entry => entry.role !== 'assistant' ? [entry] : [entry,
    ...entry.calls.filter(call => !answered.has(call.id)).map(({ id, name }) => ({ role: 'tool', id, name, text: 'Interrupted before it finished.' }))])
}

/**
 * Runs until the model stops calling tools. `chat` is `{ transcript, queue, resume }`
 * and is saved as it grows. A tool may return `{ text, after }`: `after` replaces
 * this page, so everything is saved first and the next page resumes the chat.
 */
export async function run({ chat, llm, model, system, tools, context, signal, save, on, maxTurns = 60 }) {
  chat.resume = false
  chat.transcript = repair(chat.transcript)
  await save() // first, so that a crash here cannot resume again and again
  const add = async entry => { chat.transcript.push(entry); on.entry?.(entry); await save() }

  for (let turn = 0; turn < maxTurns; turn++) {
    while (chat.queue.length) await add({ role: 'user', text: chat.queue.shift() })
    let message
    let partial = ''
    try {
      for await (const part of stream({ llm, model, system, tools, transcript: chat.transcript, signal })) {
        if (part.message) message = part.message
        else { partial += part.delta; on.delta?.(part.delta) }
      }
    } catch (error) {
      if (partial) await add({ role: 'assistant', text: partial, calls: [] })
      throw error
    }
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
        const started = performance.now()
        const result = await runTool(tools, call, { ...context, signal })
        entry.text = result.text
        entry.ms = Math.round(performance.now() - started)
        if (result.error) entry.error = true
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
    return { text: `Error: ${error?.stack || error}`, error: true }
  }
}
