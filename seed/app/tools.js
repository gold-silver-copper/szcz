const LIMIT = 30000
const clip = text => text.length > LIMIT ? `${text.slice(0, LIMIT)}\n… cut, ${text.length - LIMIT} more characters` : text
const string = description => ({ type: 'string', description })
const object = (properties, required = Object.keys(properties)) => ({ type: 'object', properties, required, additionalProperties: false })

/** What people and the agent want it to know in every chat, a line each. */
export const memory = async kernel => String(await kernel.kv.get('memory') ?? '')

export const tools = [
  {
    name: 'read',
    description: 'Read a file from the work tree.',
    parameters: object({ path: string('For example app/main.js') }),
    run: async ({ path }, { kernel }) => clip(await kernel.fs.read(path)),
  },
  {
    name: 'search',
    description: 'Find a regular expression in all files of the work tree. Returns path:line: text.',
    parameters: object({ query: string('JavaScript regular expression, for example drawSelf|--grey') }),
    async run({ query }, { kernel }) {
      const pattern = new RegExp(query)
      const found = []
      for (const path of await kernel.fs.list()) {
        const lines = (await kernel.fs.read(path)).split('\n')
        lines.forEach((line, i) => { if (pattern.test(line)) found.push(`${path}:${i + 1}: ${line.trim().slice(0, 200)}`) })
      }
      return clip(found.join('\n')) || 'No matches.'
    },
  },
  {
    name: 'write',
    description: 'Create a file in the work tree, or replace all of it. Nothing runs until apply.',
    parameters: object({ path: string('For example app/panels/synth.js'), content: string('The whole file') }),
    async run({ path, content }, { kernel }) {
      await kernel.fs.write(path, content)
      return `Wrote ${path} (${content.length} characters)`
    },
  },
  {
    name: 'edit',
    description: 'Replace one exact piece of text in a work tree file. old_text must occur exactly once.',
    parameters: object({ path: string('The file'), old_text: string('Text to replace, copied exactly'), new_text: string('What to put there') }),
    async run({ path, old_text, new_text }, { kernel }) {
      const content = await kernel.fs.read(path)
      const count = old_text ? content.split(old_text).length - 1 : 0
      if (count !== 1) throw new Error(`old_text occurs ${count} times in ${path}, not once`)
      await kernel.fs.write(path, content.replace(old_text, () => new_text))
      return `Edited ${path}`
    },
  },
  {
    name: 'js',
    description: [
      'Run JavaScript: the body of an async function. Use return for the result; console output comes back too.',
      'In scope: fs (list, read, write, remove, changed, revert on the work tree) and console.',
      'where "page" also has kernel, document, every web API of this page, and show(nodeOrHtml), which puts live content in the chat.',
      'where "worker" runs in a Web Worker that can be stopped: use it for heavy or unbounded work.',
    ].join(' '),
    parameters: object({ code: string('For example: return (await fs.list()).length'), where: { type: 'string', enum: ['page', 'worker'] } }),
    run: ({ code, where }, context) => where === 'worker' ? inWorker(code, context) : inPage(code, context),
  },
  {
    name: 'remember',
    description: 'Change your memory: the lines you get with every chat, which the user sees and edits on the start page. Keep it to what stays useful: who they are, how they like things, what you are building together, what you learned the hard way. Never put secrets in it.',
    parameters: object({ note: string('A short line to add'), forget: string('A line to remove, copied exactly') }, []),
    async run({ note, forget }, { kernel }) {
      const lines = (await memory(kernel)).split('\n').filter(line => line.trim())
      if (forget && !lines.includes(forget)) throw new Error('There is no such line. Memory is now:\n' + lines.join('\n'))
      const kept = lines.filter(line => line !== forget && line !== note)
      await kernel.kv.set('memory', [...kept, ...note ? [note] : []].join('\n'))
      return forget ? note ? 'Replaced' : 'Forgotten' : 'Remembered'
    },
  },
  {
    name: 'apply',
    description: 'Make the edited files live. They are first started out of sight; if that fails you get the errors and nothing changes. If it works, this page is replaced by the new version and the chat goes on there. Call it alone, after all edits.',
    parameters: object({ note: string('A few words for the version list, such as "Add a synth panel"') }),
    async run({ note }, { kernel }) {
      const changed = await kernel.fs.changed()
      if (!changed.length) return 'Nothing has changed, so there is nothing to apply.'
      const problem = await kernel.check()
      if (problem) return { text: `Rejected. The running version is untouched. The test start said:\n${problem}`, error: true }
      return { text: `Passed the test start and went live. Changed: ${changed.join(', ')}`, after: () => kernel.commit(note) }
    },
  },
]

function format(value) {
  if (typeof value === 'string') return value
  if (value instanceof Error) return value.stack ?? String(value)
  try { return JSON.stringify(value, null, 1) ?? String(value) } catch { return String(value) }
}

const report = (lines, result) => clip([...lines, ...result === undefined ? [] : [result]].join('\n')) || 'Done, with no output.'
const PAGE_MS = 120000

function until(work, signal, cleanup = () => {}) {
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`Still running after ${PAGE_MS / 1000} seconds`)), PAGE_MS)
    signal?.addEventListener('abort', () => reject(signal.reason), { once: true })
    work.then(resolve, reject).finally(() => clearTimeout(timer))
  }).finally(cleanup)
}

const AsyncFunction = (async () => {}).constructor

async function inPage(code, { kernel, show, signal }) {
  const lines = []
  const log = (...parts) => lines.push(parts.map(format).join(' '))
  const quiet = { ...console, log, info: log, warn: log, error: log, debug: log }
  const result = await until(new AsyncFunction('fs', 'kernel', 'show', 'console', code)(kernel.fs, kernel, show, quiet), signal)
  return report(lines, result === undefined ? undefined : format(result))
}

const WORKER = `
const waiting = new Map()
let next = 0
const fs = new Proxy({}, { get: (_, method) => (...args) => new Promise((resolve, reject) => {
  waiting.set(++next, { resolve, reject })
  postMessage({ type: 'fs', id: next, method, args })
}) })
const format = ${format}
const log = (...parts) => postMessage({ type: 'log', line: parts.map(format).join(' ') })
Object.assign(console, { log, info: log, warn: log, error: log, debug: log })
onmessage = async ({ data }) => {
  if (data.type === 'fs') {
    const { resolve, reject } = waiting.get(data.id)
    waiting.delete(data.id)
    return data.error === undefined ? resolve(data.value) : reject(new Error(data.error))
  }
  try {
    const value = await new (async () => {}).constructor('fs', data.code)(fs)
    postMessage({ type: 'done', result: value === undefined ? undefined : format(value) })
  } catch (error) { postMessage({ type: 'failed', error: String(error?.stack || error) }) }
}`

function inWorker(code, { kernel, signal }) {
  const url = URL.createObjectURL(new Blob([WORKER], { type: 'text/javascript' }))
  const worker = new Worker(url)
  const lines = []
  const work = new Promise((resolve, reject) => {
    worker.onerror = event => reject(new Error(event.message))
    worker.onmessage = async ({ data }) => {
      if (data.type === 'log') lines.push(data.line)
      if (data.type === 'done') resolve(report(lines, data.result))
      if (data.type === 'failed') reject(new Error([...lines, data.error].join('\n')))
      if (data.type !== 'fs') return
      try { worker.postMessage({ type: 'fs', id: data.id, value: await kernel.fs[data.method](...data.args) }) }
      catch (error) { worker.postMessage({ type: 'fs', id: data.id, error: String(error?.message ?? error) }) }
    }
    worker.postMessage({ type: 'run', code })
  })
  return until(work, signal, () => { worker.terminate(); URL.revokeObjectURL(url) })
}
