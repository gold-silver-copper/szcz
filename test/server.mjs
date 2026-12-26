// Serves the site like GitHub Pages does, at /szcz/,
// plus a scripted OpenAI-compatible model at /mock/v1.
import { createServer } from 'node:http'
import { readFile, stat } from 'node:fs/promises'
import { extname, join, normalize } from 'node:path'
import { fileURLToPath } from 'node:url'

const root = fileURLToPath(new URL('..', import.meta.url))
const types = { '.html': 'text/html', '.js': 'text/javascript', '.css': 'text/css', '.json': 'application/json' }

/** `hurry` shortens the kernel's patience, for tests that break thousands of versions. */
export async function serve({ hurry = false } = {}) {
  const mock = { script: [], requests: [] }
  const server = createServer(async (request, response) => {
    const url = new URL(request.url, 'http://x')
    if (url.pathname.startsWith('/mock/v1/')) return answer(mock, request, response, url)
    if (url.pathname === '/authorize') return response.writeHead(302, { location: mock.approve(url.searchParams) }).end()
    let path = normalize(decodeURIComponent(url.pathname.replace(/^\/szcz\//, '/')))
    try {
      if ((await stat(join(root, path))).isDirectory()) {
        if (!path.endsWith('/')) return response.writeHead(301, { location: `${url.pathname}/${url.search}` }).end()
        path += 'index.html'
      }
      let body = await readFile(join(root, path))
      if (path === '/sw.js' && mock.worker) body = mock.worker // an older one
      if (hurry && path.endsWith('kernel/main.js')) body = String(body).replace(/_MS = \d+/g, '_MS = 2500')
      response.writeHead(200, { 'content-type': types[extname(path)] ?? 'text/plain' }).end(body)
    } catch { response.writeHead(404).end() }
  })
  await new Promise(resolve => server.listen(0, '127.0.0.1', resolve))
  return { mock, origin: `http://127.0.0.1:${server.address().port}`, close: () => { server.closeAllConnections(); server.close() } }
}

/** The running agent: the only frame that is not waiting. */
export const agentIn = page => page.frameLocator('#stage iframe:not(.waiting)')

/** Signs the page in to the scripted model. */
export async function connectTo(origin, page) {
  await page.locator('#account:enabled').click()
  await page.getByText('Ollama, llama.cpp or another endpoint').click()
  await page.locator('#base').fill(`${origin}/mock/v1`)
  await page.getByRole('button', { name: 'Connect', exact: true }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
}

async function answer(mock, request, response, url) {
  if (url.pathname.endsWith('/models')) return response.writeHead(200, { 'content-type': 'application/json' }).end(JSON.stringify({ data: [{ id: 'mock-1', context_length: mock.context }] }))
  let body = ''
  for await (const part of request) body += part
  mock.requests.push(JSON.parse(body))
  const turn = mock.script.shift() ?? { text: `<p>pong ${mock.requests.at(-1).messages.findLast(({ role }) => role === 'user').content}</p>` }
  const send = data => response.write(`data: ${JSON.stringify(data)}\n\n`)
  response.writeHead(200, { 'content-type': 'text/event-stream' })
  const pause = () => new Promise(resolve => setTimeout(resolve, turn.slow ?? 0))
  await pause()
  if (turn.thinking) { send({ choices: [{ delta: { reasoning: turn.thinking } }] }); await pause() }
  if (turn.slow && turn.text) { send({ choices: [{ delta: { content: turn.text.slice(0, 40) } }] }); await pause(); turn.text = turn.text.slice(40) }
  if (turn.text) send({ choices: [{ delta: { content: turn.text } }] })
  for (const [index, [name, args]] of (turn.calls ?? []).entries()) {
    send({ choices: [{ delta: { tool_calls: [{ index, id: `call-${mock.requests.length}-${index}`, function: { name, arguments: JSON.stringify(args) } }] } }] })
  }
  send({ choices: [{ delta: {}, finish_reason: turn.calls ? 'tool_calls' : 'stop' }] })
  response.end('data: [DONE]\n\n')
}
