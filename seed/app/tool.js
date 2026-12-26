// The one tool: JavaScript in this page. Everything else is a function it can call.
const LIMIT = 30000
const MOST_MS = 120000
const clip = text => text.length > LIMIT ? `${text.slice(0, LIMIT)}\n… cut, ${text.length - LIMIT} more characters` : text
const AsyncFunction = (async () => {}).constructor

function print(value) {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack?.includes(value.message) ? value.stack : `${value}\n${value.stack ?? ''}` // Firefox leaves the message out
  try { return JSON.stringify(value, null, 1) ?? String(value) } catch { return String(value) }
}

export const js = {
  name: 'js',
  description: `Run JavaScript in your page: the body of an async function. You get what it returns and logs. In scope, all async:
fs.list(), fs.read(path), fs.write(path, text), fs.remove(path), fs.changed(), fs.revert(): a draft of your files. Nothing runs until apply.
fs.edit(path, old, new): replaces a piece of a file. old must be copied exactly and occur once.
apply(note): starts the draft out of sight and tests it. If it fails you get the reason and nothing changes. If it passes, it replaces this page and the chat goes on there. Call it last.
show(nodeOrHtml): puts something live in the chat.
Return only what you need: files can be long. Look, change, check and apply in separate steps.`,
  parameters: {
    type: 'object', additionalProperties: false, required: ['note', 'code'],
    properties: { note: { type: 'string', description: 'What this step does, in a few words' }, code: { type: 'string' } },
  },
  async run({ code }, { kernel, show, signal }) {
    const lines = []
    let after
    const fs = {
      ...kernel.fs,
      async edit(path, before, next) {
        const text = await kernel.fs.read(path)
        const count = before ? text.split(before).length - 1 : 0
        if (count !== 1) throw new Error(`That text occurs ${count} times in ${path}, not once. Nothing was changed.`)
        await kernel.fs.write(path, text.replace(before, () => next))
      },
    }
    async function apply(note) {
      const changed = await fs.changed()
      if (!changed.length) throw new Error('Nothing has changed, so there is nothing to apply.')
      const problem = await kernel.check()
      if (problem) throw new Error(`Rejected. The running version is untouched. The test said:\n${problem}`)
      after = () => kernel.commit(note)
      lines.push(`Passed the test and went live. Changed: ${changed.join(', ')}`)
    }
    const log = (...parts) => lines.push(parts.map(print).join(' '))
    const quiet = { ...console, log, info: log, warn: log, error: log, debug: log }
    let error = false
    try {
      const value = await new Promise((resolve, reject) => {
        setTimeout(reject, MOST_MS, new Error(`Still running after ${MOST_MS / 1000} seconds`))
        signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
        new AsyncFunction('fs', 'apply', 'show', 'kernel', 'console', code)(fs, apply, show, kernel, quiet).then(resolve, reject)
      })
      if (value !== undefined) lines.push(print(value))
    } catch (problem) {
      signal?.throwIfAborted()
      error = true
      lines.push(print(problem))
    }
    return { text: clip(lines.join('\n')) || 'Done. Nothing was returned.', error, after }
  },
}
