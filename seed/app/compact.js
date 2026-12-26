// Makes room when a chat outgrows the model's memory. The old part is summarised
// for the model; the transcript, and so what you see, keeps everything. A
// { role: 'summary', text } entry marks the place: the model gets it and what follows.
// The design is Pi's: act before the limit, keep the latest part word for word.
import { parseArgs, stream } from './ai.js'

export const WINDOW = 128000 // for models that do not say how much they can read
const RESERVE = 16000 // room for the answer
const KEEP = 20000 // how much of the end stays as it was
const RESULT = 2000 // characters of a tool result worth summarising

/** What providers say when a request was too long for the model. */
export const TOO_LONG = /context.?(length|window|size)|prompt (is )?too long|too long for|request_too_large|input token count|maximum (prompt|context|allowed input) length|reduce the length|exceeds the limit of \d|model token limit|request too large/i

/** The limit a refusal names, which can be a plan's and far below the model's own. */
export const statedLimit = message => Number(/\blimit:? (\d{4,})/i.exec(message)?.[1]) || undefined

export const measure = text => Math.ceil((text?.length ?? 0) / 4) // tokens, on the high side
const weigh = entry => measure(entry.text) + (entry.calls ?? []).reduce((sum, { name, args }) => sum + measure(name + args), 0)
const lastSummary = transcript => transcript.findLastIndex(entry => entry.role === 'summary')

/** The part of a transcript that the model gets. */
export function visible(transcript) {
  const at = lastSummary(transcript)
  return at < 0 ? transcript : [{ role: 'user', text: `Our conversation so far, summarised:\n\n${transcript[at].text}` }, ...transcript.slice(at + 1)]
}

/** How many tokens the next request takes: what the model last counted, and an estimate of the rest. */
export function contextSize(transcript, overhead = 0) {
  const counted = transcript.findLastIndex(entry => entry.usage)
  if (counted <= lastSummary(transcript)) return visible(transcript).reduce((sum, entry) => sum + weigh(entry), overhead)
  const { input, cached, output } = transcript[counted].usage
  return transcript.slice(counted + 1).reduce((sum, entry) => sum + weigh(entry), input + cached + output)
}

const reserve = window => Math.min(RESERVE, window * .2)
export const isFull = (transcript, window, overhead) => contextSize(transcript, overhead) > window - reserve(window)

/** Where the part to keep starts, never between a step and its result. -1 if there is nothing worth summarising. */
export function cutPoint(transcript, keep) {
  const start = lastSummary(transcript) + 1
  const possible = transcript.flatMap(({ role }, i) => i > start && role !== 'tool' ? [i] : [])
  let kept = 0
  for (let i = transcript.length - 1; i >= start; i--) {
    kept += weigh(transcript[i])
    if (kept >= keep) return possible.find(at => at >= i) ?? possible.at(-1) ?? -1
  }
  return -1
}

/** Plain text, so that the summariser describes the work and does not go on with it. */
const describe = entry => ({
  user: () => `[User]: ${entry.text}`,
  assistant: () => [entry.text && `[Assistant]: ${entry.text}`, ...entry.calls.map(({ name, args }) => `[Assistant calls ${name}]: ${args}`)].filter(Boolean).join('\n'),
  tool: () => `[Result of ${entry.name}]: ${entry.text.length > RESULT ? `${entry.text.slice(0, RESULT)} [${entry.text.length - RESULT} more characters]` : entry.text}`,
})[entry.role]()

const SYSTEM = 'You summarise a conversation between a user and a coding agent, so that the agent can go on without it. Do not continue the conversation and do not answer questions in it. Output only the summary.'
const FORMAT = `Use these headings, in plain text, and keep each part short. Keep exact file paths, function names, values and error messages.

Goal: what the user is trying to do
Wishes: constraints and preferences they stated
Done: what was completed
Doing: what is in progress, and the user's latest request if it is not finished
Stuck: problems that are not solved
Decisions: each with its reason
Next: the steps to take, in order
Remember: data, snippets or references needed to go on`

async function summarise({ llm, model, text, previous, focus, signal, onWait }) {
  const prompt = [
    `<conversation>\n${text}\n</conversation>`,
    previous && `<summary-so-far>\n${previous}\n</summary-so-far>\n\nWork the new conversation into the summary so far. Keep what still matters, move finished work to Done, and drop what no longer applies.`,
    FORMAT,
    focus && `Pay special attention to: ${focus}`,
  ].filter(Boolean).join('\n\n')
  let summary = ''
  for await (const part of stream({ llm, model, system: SYSTEM, tools: [], transcript: [{ role: 'user', text: prompt }], signal, onWait })) summary += part.text ?? ''
  if (summary.trim().length < 20) throw new Error('The model returned no summary. Nothing was changed.')
  return summary.trim()
}

/** Summarises the older part of the chat. Returns whether there was anything to do. */
export async function compact({ chat, llm, model, window = WINDOW, focus, asked = false, signal, onWait }) {
  const { transcript } = chat
  const before = lastSummary(transcript)
  const all = transcript.slice(before + 1).reduce((sum, entry) => sum + weigh(entry), 0)
  const cut = cutPoint(transcript, Math.min(KEEP, window * .3, asked ? all / 2 : Infinity))
  if (cut < 0) return false

  // Piece by piece if it is too much to read at once.
  const most = (window - reserve(window)) * 4 * .6
  const pieces = ['']
  for (const entry of transcript.slice(before + 1, cut)) {
    const text = describe(entry).slice(0, most)
    if (pieces.at(-1) && pieces.at(-1).length + text.length > most) pieces.push('')
    pieces.push(`${pieces.pop()}${text}\n\n`)
  }
  let summary = transcript[before]?.text.split('\n\nFiles changed: ')[0]
  for (const text of pieces) summary = await summarise({ llm, model, text, previous: summary, focus, signal, onWait })

  const code = transcript.slice(0, cut).flatMap(entry => entry.calls ?? []).map(({ args }) => parseArgs(args).code).join('\n')
  const changed = new Set([...code.matchAll(/fs\.(?:write|edit)\(\s*['"`]([^'"`]+)/g)].map(([, path]) => path))
  if (changed.size) summary += `\n\nFiles changed: ${[...changed].join(', ')}`
  for (const entry of transcript.slice(cut)) delete entry.usage // counted when more was in view
  transcript.splice(cut, 0, { role: 'summary', text: summary })
  return true
}
