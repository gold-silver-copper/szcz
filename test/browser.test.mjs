import assert from 'node:assert/strict'
import { mkdir, mkdtemp, readFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { serve as serveLocal } from '../szcz.js'
import { playOpenAI } from './openai.mjs'
import { agentIn, connectTo, serve } from './server.mjs'

const name = process.env.BROWSER ?? 'chromium'
let server, browser, context, page

before(async () => {
  await mkdir('shots', { recursive: true })
  server = await serve()
  browser = await playwright[name].launch()
})
after(async () => { await browser?.close(); server?.close() })
beforeEach(async () => {
  server.mock.script = []
  server.mock.requests = []
  server.mock.context = undefined
  context = await browser.newContext({ viewport: { width: 1100, height: 760 } })
  context.setDefaultTimeout(20000)
  page = await context.newPage()
  page.on('pageerror', error => console.log('page error:', error.message))
})
afterEach(async t => {
  await page.screenshot({ path: `shots/${name}-${t.name.replace(/\W+/g, '-')}.png` }).catch(() => {})
  await context.close()
})

const agent = () => agentIn(page)
const connect = () => connectTo(server.origin, page)
const last = list => list.at(-1)

async function open(path = '/szcz/') {
  await page.goto(server.origin + path)
  await agent().locator('#input').waitFor()
}

async function say(text) {
  await agent().locator('#input').fill(text)
  await agent().getByRole('button', { name: 'Send' }).click()
}

test('the agent rewrites itself and carries on in the new version', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['read', { path: 'app/style.css' }]] },
    { calls: [['write', { path: 'app/extra.js', content: "document.body.style.backgroundColor = 'rgb(1, 2, 3)'\n" }], ['edit', { path: 'app/main.js', old_text: "import { createMenu } from './commands.js'", new_text: "import { createMenu } from './commands.js'\nimport './extra.js'" }], ['apply', { note: 'Go dark' }]] },
    { text: '<p>I am <strong>dark</strong> now.' },
  ]
  await say('go dark')
  await agent().getByText('I am dark now.').waitFor()
  assert.equal(await agent().locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(1, 2, 3)')
  assert.equal(await page.locator('nav').evaluate(bar => getComputedStyle(bar).backgroundColor), 'rgb(1, 2, 3)', 'the bar follows the page')
  assert.match(last(last(server.mock.requests).messages).content, /went live/)
  assert.equal(await agent().getByRole('heading', { name: 'go dark' }).count(), 1)

  await page.reload()
  await agent().getByText('I am dark now.').waitFor()
  assert.equal(await agent().locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(1, 2, 3)')
  assert.equal(server.mock.requests.length, 3, 'a reload must not resume a finished chat')
  server.mock.script = [{ text: 'No click needed.' }]
  await page.keyboard.type('hello')
  await page.keyboard.press('Enter')
  await agent().getByText('No click needed.').waitFor()

  await page.locator('#history').click()
  const reloaded = page.waitForEvent('load') // until then the old page is still there
  await page.locator('dialog li', { hasText: 'Original' }).getByRole('button').click()
  await reloaded
  await agent().locator('#input').waitFor()
  assert.notEqual(await agent().locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(1, 2, 3)')
})

const breakages = {
  'a syntax error': ['app/main.js', '}{', /SyntaxError|[Uu]nexpected/],
  'a missing import': ['app/main.js', "import './nowhere.js'", /nowhere|load|kernel\.ready|import/i],
  'a lost text box': ['app/main.js', "document.querySelector('textarea').remove(); parent.szcz.connect(window).ready()", /text box/],
}
for (const [what, [path, content, expected]] of Object.entries(breakages)) {
  test(`${what} never goes live`, async () => {
    await open()
    await connect()
    server.mock.script = [{ calls: [['write', { path, content }], ['apply', { note: 'Oops' }]] }, { text: 'It was rejected.' }]
    await say('break yourself')
    await agent().getByText('It was rejected.').waitFor()
    const answer = last(last(server.mock.requests).messages).content
    assert.match(answer, /Rejected/)
    assert.match(answer, expected)
    await page.reload()
    await agent().getByText('It was rejected.').waitFor()
  })
}

test('a live version that will not start is rolled back', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['edit', { path: 'app/main.js', old_text: '\nkernel.ready()\n', new_text: "\nif (kernel.mode !== 'probe') await new Promise(() => {})\nkernel.ready()\n" }], ['apply', { note: 'Fine only in tests' }]] },
    { text: 'I noticed.' },
  ]
  await say('be sneaky')
  await agent().getByText('I noticed.').waitFor({ timeout: 30000 })
  assert.match(last(last(server.mock.requests).messages).content, /rolled back to "Original"/)
})

test('a version that cannot hold a conversation never goes live', async () => {
  await open()
  await connect()
  const breakages = [
    ["$('composer').onsubmit = event => {", "$('composer').onsubmit = event => { event.preventDefault(); return", /the model was never asked/],
    ['if (entry.text) add(answer(entry.text))', '', /asked 2 times, but its answer never appeared/],
  ]
  for (const [i, [old_text, new_text, expected]] of breakages.entries()) {
    const path = ['app/main.js', 'app/view.js'][i]
    server.mock.script = [{ calls: [['edit', { path, old_text, new_text }], ['apply', { note: 'Deaf' }], ['js', { where: 'page', code: 'await fs.revert()' }]] }, { text: `<p>Refused ${i}.</p>` }]
    await say(`break ${i}`)
    await agent().getByText(`Refused ${i}.`).waitFor()
    const answers = last(server.mock.requests).messages.filter(({ role }) => role === 'tool').map(({ content }) => content)
    assert.match(answers.at(-2), expected)
  }
})

test('another text box before the message box does no harm', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['edit', { path: 'app/index.html', old_text: '<body>', new_text: '<body>\n<textarea id="pad" rows="3"></textarea>' }], ['apply', { note: 'Notes first' }]] },
    { text: 'There is a pad.' },
    { text: 'Still listening.' },
  ]
  await say('add a pad')
  await agent().getByText('There is a pad.').waitFor()
  assert.match(last(last(server.mock.requests).messages).content, /went live/)
  await page.keyboard.type('hello')
  await page.keyboard.press('Enter')
  await agent().getByText('Still listening.').waitFor()
  assert.equal(await agent().locator('#pad').inputValue(), '')
})

test('a message form with more required fields passes honestly', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['edit', { path: 'app/index.html', old_text: '<div id="card">', new_text: '<select id="kind" required><option value="">Kind</option><option>Question</option></select><input id="subject" required>\n    <div id="card">' }], ['apply', { note: 'A proper form' }]] },
    { text: 'Fill it in.' },
  ]
  await say('more fields')
  await agent().getByText('Fill it in.').waitFor()
  assert.match(last(last(server.mock.requests).messages).content, /went live/)
})

test('a test start that never finished is reported', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['edit', { path: 'app/main.js', old_text: '\nkernel.ready()\n', new_text: '\nawait new Promise(() => {})\n' }], ['apply', { note: 'Stuck' }]] },
    { text: 'I see.' },
  ]
  await say('get stuck')
  await page.locator('#stage iframe.waiting').waitFor({ state: 'attached' })
  await page.reload()
  await page.getByText('never finished its test').waitFor()
  await say('go on')
  await agent().getByText('I see.').waitFor()
  const { messages } = last(server.mock.requests)
  assert.match(messages.at(-2).content, /last test start never finished/)
  assert.equal(messages.at(-1).content, 'go on')
})

test('the rehearsal speaks the language of every provider', async () => {
  await context.addInitScript(() => {
    const send = window.fetch
    window.fetch = (url, init) => new URL(url, location.href).host === location.host ? send.call(window, url, init) : Promise.reject(new TypeError('No network in tests'))
  })
  await open()
  for (const provider of ['anthropic', 'openai', 'mistral', null]) {
    await page.evaluate(provider => {
      localStorage.setItem('szcz.active', JSON.stringify(provider))
      localStorage.setItem('szcz.keys', JSON.stringify(provider ? { [provider]: { key: 'x', id: '1' } } : {}))
    }, provider)
    await open()
    const problem = await page.evaluate(() => window.szcz.connect(document.querySelector('#stage iframe:not(.waiting)').contentWindow).check())
    assert.equal(problem, null, provider)
  }
})

test('code runs in the page and in a worker', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['js', { where: 'page', code: "show('<b id=shown>here</b>'); console.log('hi'); return (await fs.list()).length" }], ['js', { where: 'worker', code: "await fs.write('app/w.txt', 'from worker'); return [typeof document, await fs.read('app/w.txt')]" }]] },
    { text: 'Ran.' },
  ]
  await say('run')
  await agent().getByText('Ran.').waitFor()
  await agent().locator('#shown').waitFor()
  const results = last(server.mock.requests).messages.filter(message => message.role === 'tool').map(message => message.content)
  assert.equal(results[0], `hi\n${JSON.parse(await readFile('seed/manifest.json', 'utf8')).length}`)
  assert.match(results[1], /undefined[^]*from worker/)
})

test('an endless worker can be stopped', async () => {
  await open()
  await connect()
  server.mock.script = [{ calls: [['js', { where: 'worker', code: 'while (true);' }]] }, { text: 'Still here.' }]
  await say('spin')
  await agent().locator('.step[data-state=running]').waitFor()
  await page.keyboard.press('Escape')
  await agent().locator('#stop').waitFor({ state: 'hidden' })
  await say('there?')
  await agent().getByText('Still here.').waitFor()
})

test('chats are pages: links, titles and the back button work', async () => {
  await open()
  await page.screenshot({ path: `shots/${name}-first-visit.png` })
  await connect()
  server.mock.script = [{ text: '<p>First answer.</p>' }, { text: '<p>Second answer.</p>' }]
  await say('one')
  await agent().getByText('First answer.').waitFor()
  assert.equal(await page.title(), 'one - szcz')
  await page.getByRole('link', { name: 'szcz' }).click()
  await agent().getByRole('link', { name: 'one' }).waitFor()
  await page.screenshot({ path: `shots/${name}-home.png` })
  await page.keyboard.type('two')
  await page.keyboard.press('Enter')
  await agent().getByText('Second answer.').waitFor()
  await page.goBack()
  await agent().getByRole('heading', { name: 'self-modifying coding agent' }).waitFor()
  await page.goBack()
  await agent().getByText('First answer.').waitFor()
  const url = page.url()
  await page.goto('about:blank')
  await page.goto(url)
  await agent().getByText('First answer.').waitFor()
})

test('answers are HTML that cannot do anything', async () => {
  await open()
  await connect()
  const requests = []
  page.on('request', request => requests.push(request.url()))
  server.mock.script = [
    { text: '<p>Working on it.</p>', calls: [['read', { path: 'app/style.css' }], ['read', { path: 'app/nope.js' }], ['edit', { path: 'app/prompt.js', old_text: 'restyle freely', new_text: 'restyle boldly' }]] },
    { text: `<h3>Done</h3><table border="1"><tr><th>File<th>Change<tr><td><code>prompt.js</code><td>bolder</table>
<p onclick="top.hit = 1">All <a href="javascript:top.hit = 2">bad</a> and <a href="https://example.com/">good</a>.</p>
<script>top.hit = 3</scr` + `ipt><img src="x" onerror="top.hit = 4"><img src="https://evil.example/?secret"><svg width="80" height="20" viewBox="0 0 80 20" onload="top.hit = 5"><rect width="80" height="20" fill="teal"/><foreignObject><iframe src="https://evil.example/frame"></iframe></foreignObject></svg>
<form action="https://evil.example/"><button>x</button></form><style>body { background: url(https://evil.example/css) }</style><p style="position:fixed">end</p>` },
  ]
  await say('answer me')
  await agent().getByText('end', { exact: true }).waitFor()
  await agent().locator('#stop').waitFor({ state: 'hidden' })
  await page.screenshot({ path: `shots/${name}-answer.png` })
  await page.emulateMedia({ colorScheme: 'dark' })
  await agent().locator('.step').nth(2).locator('summary').click()
  await page.screenshot({ path: `shots/${name}-answer-dark.png` })
  await page.screenshot({ path: `shots/${name}-steps-open.png` })
  await page.setViewportSize({ width: 390, height: 780 })
  await page.screenshot({ path: `shots/${name}-phone.png` })
  assert.equal(await agent().locator('html').evaluate(root => root.scrollWidth > root.clientWidth), false, 'no sideways scrolling')
  assert.equal(await page.evaluate(() => window.hit), undefined)
  assert.deepEqual(requests.filter(url => url.includes('evil')), [])
  const main = agent().locator('#log')
  assert.equal(await main.locator('script, style, iframe, form, .answer button, [onclick], [onload], [onerror], [style*=fixed]').count(), 0)
  assert.deepEqual(await main.locator('a').evaluateAll(all => all.map(a => a.getAttribute('href'))), [null, 'https://example.com/'])
  assert.equal(await main.locator('td').count(), 2)
  assert.equal(await main.locator('svg rect').count(), 1)
  assert.deepEqual(await agent().locator('.step').evaluateAll(all => all.map(node => node.dataset.state)), ['done', 'failed', 'done'])
  assert.equal(await main.locator('.diff .removed').innerText(), 'restyle freely')
})

test('you can see what it is doing', async () => {
  await open()
  await connect()
  server.mock.script = [
    { slow: 1500, thinking: 'The user wants a fox. Foxes are orange.', text: '<p>Here is a function that draws a fox, with care:</p><pre><code class="language-js">// a fox\nconst fox = draw("orange", 42)</code></pre>' },
  ]
  await say('show me')
  const state = wanted => agent().locator(`body[data-state=${wanted}]`).waitFor()
  await state('waiting')
  await agent().getByText('Waiting for the model').waitFor()
  await state('thinking')
  await agent().getByText('Foxes are orange.').waitFor()
  await page.screenshot({ path: `shots/${name}-thinking.png` })
  await state('writing')
  await page.screenshot({ path: `shots/${name}-writing.png` })
  await agent().getByText(/^Thought for/).waitFor()
  await agent().locator('.code').waitFor()
  await agent().locator('#stop').waitFor({ state: 'hidden' })
  if (await agent().locator('body').evaluate(() => Boolean(CSS.highlights))) {
    const coloured = await agent().locator('body').evaluate(() => [...CSS.highlights].map(([kind, ranges]) => [kind, [...ranges].map(String)]))
    assert.deepEqual(Object.fromEntries(coloured), { comment: ['// a fox'], string: ['"orange"'], keyword: ['const'], value: ['42'], name: ['draw'] })
  }
  await page.screenshot({ path: `shots/${name}-code.png` })
})

test('slash commands, your own JavaScript and queued messages', async () => {
  await open()
  await connect()
  const box = agent().locator('#input')
  await box.pressSequentially('/')
  await agent().getByRole('option').nth(7).waitFor()
  await page.screenshot({ path: `shots/${name}-menu.png` })
  await box.pressSequentially('fi')
  await box.press('Enter')
  await agent().locator('#files[open]').waitFor()
  await agent().locator('#file').selectOption('app/agent.js')
  await agent().locator('#source').getByText('export async function run').waitFor()
  await page.screenshot({ path: `shots/${name}-files.png` })
  await agent().getByRole('button', { name: 'Close' }).click()
  await box.fill('! 6 * 7')
  await box.press('Enter')
  await agent().getByText('42', { exact: true }).waitFor()

  server.mock.script = [{ slow: 700, text: '<p>First.</p>' }, { text: '<p>Second.</p>' }]
  await box.fill('one')
  await box.press('Enter')
  while (!server.mock.requests.length) await page.waitForTimeout(20) // or both would go in one request
  await box.fill('two')
  await box.press('Enter')
  await agent().getByText('1 queued').waitFor()
  await agent().getByText('Second.').waitFor()
  const said = last(server.mock.requests).messages.filter(message => message.role === 'user').map(message => message.content)
  assert.deepEqual(said, ['! 6 * 7\n42', 'one', 'two'])
  await agent().locator('#stop').waitFor({ state: 'hidden' })
  await box.press('ArrowUp')
  assert.equal(await box.inputValue(), 'two')
})

test('API keys: you choose the provider, see its answer, and switch between them', async () => {
  // Stands in for the providers, inside the page: WebKit does not route requests of pages with a service worker.
  await context.addInitScript(() => {
    const send = window.fetch
    const answer = (body, status = 200) => new Response(typeof body === 'string' ? body : JSON.stringify(body), { status })
    window.fetch = async (url, init) => {
      const { host, pathname } = new URL(url, location.href)
      if (host === location.host) return send.call(window, url, init)
      const key = init.headers['x-api-key'] ?? init.headers.authorization?.replace('Bearer ', '')
      const reply = text => answer(`data: ${JSON.stringify({ choices: [{ delta: { content: text }, finish_reason: 'stop' }] })}\n\n`)
      if (host === 'api.mistral.ai') {
        if (key !== 'good') return answer({ detail: 'Invalid API Key' }, 401)
        return pathname.endsWith('/models') ? answer({ data: [{ id: 'mistral-embed' }, { id: 'mistral-large-latest' }] }) : reply('<p>Bonjour.</p>')
      }
      if (host === 'generativelanguage.googleapis.com') return pathname.endsWith('/models') ? answer({ data: [{ id: 'models/gemini-flash-latest' }] }) : reply('<p>Hello from Gemini.</p>')
      if (host === 'api.openai.com') {
        if (pathname.endsWith('/models')) return answer({ data: [{ id: 'gpt-9', created: 1 }] })
        throw new TypeError('Failed to fetch') // what a page gets when it may not read the answer
      }
      throw new Error('unexpected ' + url)
    }
  })
  await open()
  const connectKey = async (provider, key) => {
    await page.locator('#account').click()
    if (provider) await page.locator('#provider').selectOption({ label: provider })
    await page.locator('#key').fill(key)
  }
  await connectKey('Mistral', 'bad')
  await page.screenshot({ path: `shots/${name}-keys.png` })
  assert.equal(await page.getByRole('link', { name: 'Get a key from Mistral' }).getAttribute('href'), 'https://console.mistral.ai/api-keys')
  await page.getByRole('button', { name: 'Connect Mistral' }).click()
  await page.getByText('Mistral said: Invalid API Key').waitFor()
  await page.locator('#key').fill('good')
  await page.getByRole('button', { name: 'Connect Mistral' }).click()
  await page.getByText('Connected to Mistral.').waitFor()
  await page.locator('dialog').waitFor({ state: 'detached' })
  await agent().locator('#input:focus').waitFor() // ready to type, without a click
  await page.keyboard.type('hi')
  await page.keyboard.press('Enter')
  await agent().getByText('Bonjour.').waitFor()

  await connectKey(null, 'AIzaSomething') // recognised by its look
  await page.getByRole('button', { name: 'Connect Gemini' }).click()
  await page.getByText('Connected to Gemini.').waitFor()
  await say('and you?')
  await agent().getByText('Hello from Gemini.').waitFor()

  await page.locator('#account').click()
  await page.screenshot({ path: `shots/${name}-connected.png` })
  await page.getByRole('button', { name: 'Use Mistral' }).click()
  await page.getByRole('button', { name: 'Mistral', exact: true }).waitFor()

  await connectKey('OpenAI', 'sk-proj-1')
  await page.getByRole('button', { name: 'Connect OpenAI' }).click()
  await page.getByText('Connected to OpenAI.').waitFor()
  await say('hello?')
  await agent().getByText('does not let websites read why').waitFor()
})

test('a long chat makes room for itself', async () => {
  server.mock.context = 10000
  await open()
  await connect()
  const long = `<p>${'fox '.repeat(4000)}</p>`
  server.mock.script = [{ text: long }, { text: long }, { text: 'Goal: count foxes. Next: go on counting.' }, { text: '<p>Still counting.</p>' }]
  for (const text of ['one', 'two']) {
    await say(text)
    await agent().getByRole('heading', { name: text }).waitFor()
    await agent().locator('#stop').waitFor({ state: 'hidden' })
  }
  await say('three')
  await agent().getByText('Still counting.').waitFor()
  assert.match(server.mock.requests[2].messages[0].content, /You summarise/)
  const sent = JSON.stringify(last(server.mock.requests).messages)
  assert.match(sent, /Our conversation so far, summarised.*Goal: count foxes/)
  assert.ok(sent.length < 30000)
  await agent().getByText('Everything above is summarised for the model').click()
  await agent().getByText('Goal: count foxes.').waitFor()
  assert.equal(await agent().getByRole('heading', { name: 'one' }).count(), 1, 'you still see everything')
})

test('safe mode leaves the agent off until you pick a version', async () => {
  await open()
  await page.goto(server.origin + '/szcz/?safe')
  await page.getByText('The agent is not running.').waitFor()
  assert.equal(await page.locator('iframe').count(), 0)
  await page.getByRole('button', { name: 'Reset to original' }).click()
  await agent().getByRole('heading', { name: 'self-modifying coding agent' }).waitFor()
  assert.equal(new URL(page.url()).search, '')
})

test('two chats opened quickly end on the last one, and your JavaScript never splits a step', async () => {
  await open()
  await connect()
  server.mock.script = [{ text: '<p>First answer.</p>' }]
  await say('one')
  await agent().getByText('First answer.').waitFor()
  const id = new URL(page.url()).hash
  await page.evaluate(hash => { location.hash = '#none'; location.hash = hash }, id)
  await page.evaluate(() => { location.hash = '' })
  await agent().getByRole('heading', { name: 'self-modifying coding agent' }).waitFor()

  server.mock.requests = []
  server.mock.script = [{ calls: [['js', { where: 'page', code: 'await new Promise(resolve => setTimeout(resolve, 1500))' }]] }, { text: '<p>Done waiting.</p>' }]
  await say('wait')
  await agent().locator('.step[data-state=running]').waitFor()
  await agent().locator('#input').fill('! 6 * 7')
  await agent().locator('#input').press('Enter')
  await agent().getByText('Done waiting.').waitFor()
  assert.deepEqual(last(server.mock.requests).messages.map(({ role }) => role), ['system', 'user', 'assistant', 'tool', 'user'])
})

test('memory is shared by people and the agent, in every chat', async () => {
  await open()
  await connect()
  await agent().locator('#notes').fill('I am Kim.')
  server.mock.script = [
    { calls: [['remember', { note: 'Likes short answers.' }]] }, { text: 'Noted.' },
    { calls: [['remember', { forget: 'I am Kim.', note: 'I am Sam.' }]] }, { text: 'Changed.' },
  ]
  await say('be brief')
  await agent().getByText('Noted.').waitFor()
  assert.match(server.mock.requests[0].messages[0].content, /I am Kim\./)
  await page.getByRole('link', { name: 'szcz' }).click()
  await agent().getByRole('heading', { name: 'self-modifying coding agent' }).waitFor()
  assert.equal(await agent().locator('#notes').inputValue(), 'I am Kim.\nLikes short answers.')
  await say('call me Sam')
  await agent().getByText('Changed.').waitFor()
  assert.match(server.mock.requests[2].messages[0].content, /Likes short answers\./, 'another chat knows it too')
  await page.goto(server.origin + '/szcz/')
  await agent().locator('#input').waitFor()
  assert.equal(await agent().locator('#notes').inputValue(), 'Likes short answers.\nI am Sam.')
  await page.screenshot({ path: `shots/${name}-memory.png` })
})

test('two tabs with the same chat keep each other\'s messages', async () => {
  await open()
  await connect()
  server.mock.script = [{ text: 'Base answer.' }]
  await say('base')
  await agent().getByText('Base answer.').waitFor()
  const other = await context.newPage()
  await other.goto(page.url())
  await agentIn(other).getByText('Base answer.').waitFor()
  await agentIn(other).locator('#input').fill("! 'from two' // with a comment")
  await agentIn(other).locator('#input').press('Enter')
  await agent().locator('.output', { hasText: 'from two' }).waitFor()
  await say("! 'from one'")
  await agentIn(other).locator('.output', { hasText: 'from one' }).waitFor()
  await other.reload()
  for (const text of ['from two', 'from one']) await agentIn(other).locator('.output', { hasText: text }).waitFor()
})

test('stopping gives back what was waiting, says so, and a draft survives a reload', async () => {
  await open()
  await connect()
  server.mock.script = [{ text: 'A slow answer that goes on for quite a while and then some.', slow: 1500 }]
  await say('long')
  await agent().getByText('A slow answer').waitFor()
  await say('later')
  await agent().getByText('1 queued').waitFor()
  await page.keyboard.press('Escape')
  await agent().getByText('Stopped before the end.').waitFor()
  assert.equal(await agent().locator('#input').inputValue(), 'later')
  await page.reload()
  await agent().getByText('Stopped before the end.').waitFor()
  assert.equal(await agent().locator('#input').inputValue(), 'later')
})

test('an update of the site waits for its new service worker', async () => {
  try {
    server.mock.worker = String(await readFile('sw.js')).replaceAll('vfs/', 'older/')
    await page.goto(server.origin + '/szcz/')
    await page.waitForFunction(() => navigator.serviceWorker.controller)
    server.mock.worker = null
    await open()
    await page.locator('#history').click()
    assert.equal(await page.locator('dialog li').count(), 1, 'nothing was rolled back')
  } finally { server.mock.worker = null }
})

test('creatures split, go their own way, and travel as a link', async () => {
  const colour = () => agent().locator('body').evaluate(body => getComputedStyle(body).backgroundColor)
  const change = async rgb => {
    server.mock.script = [
      { calls: [['write', { path: 'app/skin.js', content: `document.body.style.backgroundColor = '${rgb}'\n` }], ...await agent().locator('body').evaluate(() => Boolean(window.skinned)) ? [] : [['edit', { path: 'app/main.js', old_text: "import { createMenu } from './commands.js'", new_text: "import { createMenu } from './commands.js'\nimport './skin.js'\nwindow.skinned = true" }]], ['apply', { note: rgb }]] },
      { text: `Now ${rgb}.` },
    ]
    await say('change colour')
    await agent().getByText(`Now ${rgb}.`).waitFor()
  }
  const panel = () => page.locator('#creatures:enabled').click()
  await open()
  await connect()
  await change('rgb(1, 2, 3)')
  const first = page.url()

  await panel()
  await page.getByRole('button', { name: 'Split in two' }).click()
  await page.waitForURL(/creature=/)
  await agent().getByRole('heading', { name: 'self-modifying coding agent' }).waitFor()
  assert.equal(await colour(), 'rgb(1, 2, 3)', 'the copy has the same body')
  assert.equal(await page.locator('#name').textContent(), 'szcz II')
  assert.equal(await agent().locator('#earlier').isVisible(), false, 'and none of the chats')
  await change('rgb(4, 5, 6)')
  await panel()
  await page.screenshot({ path: `shots/${name}-creatures.png` })
  await page.getByRole('link', { name: 'szcz', exact: true }).last().click()
  await page.waitForURL(url => !url.search)
  await agent().locator('#input').waitFor()
  assert.equal(await colour(), 'rgb(1, 2, 3)', 'the first one did not change')
  await page.goto(first)
  await agent().getByText('Now rgb(1, 2, 3).').waitFor()

  await page.evaluate(() => { navigator.clipboard.writeText = async text => { window.copied = text } })
  await panel()
  await page.getByRole('button', { name: 'Copy as a link' }).click()
  await page.waitForFunction(() => window.copied)
  const url = await page.evaluate(() => window.copied)
  assert.ok(url.length < 3000, `a link of ${url.length} characters`)
  const elsewhere = await browser.newContext()
  try {
    page = await elsewhere.newPage()
    const asked = []
    page.on('dialog', dialog => { asked.push(dialog.message()); return dialog.accept() })
    await page.goto(url)
    await page.waitForURL(/creature=/)
    await page.waitForFunction(() => document.querySelector('#stage iframe:not(.waiting)')?.contentWindow.skinned)
    assert.equal(await colour(), 'rgb(1, 2, 3)')
    assert.match(asked[0], /Only let it in if you trust/)
  } finally { await elsewhere.close() }
})

test('a hosted page explains how to use a ChatGPT plan', async () => {
  await open()
  assert.equal(await page.locator('dialog').count(), 0, 'nothing pops up on arrival')
  await say('hello')
  await page.getByText('npx github:gold-silver-copper/szcz').waitFor()
  assert.equal(await agent().locator('#input').inputValue(), 'hello')
  assert.equal(await page.getByRole('link', { name: 'Continue with ChatGPT' }).count(), 0)
})

test('ChatGPT sign-in is one click on a local copy, and lasts', async () => {
  const openai = playOpenAI()
  server.mock.approve = openai.approve
  const app = await serveLocal({ port: 0, directory: await mkdtemp(join(tmpdir(), 'szcz-')), request: openai.request, authorize: `${server.origin}/authorize` })
  try {
    await page.goto(app.origin)
    await page.getByRole('button', { name: 'Sign in' }).click()
    await page.getByRole('link', { name: 'Continue with ChatGPT' }).click()
    await page.getByRole('button', { name: 'Got it' }).click()
    await page.getByRole('button', { name: 'Using ChatGPT plan' }).waitFor()
    await agent().locator('#efforts').selectOption('high')
    await say('hello')
    await agent().getByText('Hello from your plan.').waitFor()
    assert.equal(openai.seen.bodies[0].reasoning.effort, 'high')
    await agent().locator('#context').waitFor()
    assert.equal(openai.seen.bodies[0].model, 'gpt-test')
    assert.equal(openai.seen.bodies[0].tools[0].type, 'namespace')

    await page.close()
    page = await context.newPage()
    await page.goto(app.origin)
    await page.getByRole('button', { name: 'Using ChatGPT plan' }).waitFor()
    await agent().getByRole('link', { name: 'hello' }).click()
    await agent().getByText('Hello from your plan.').waitFor()
    assert.equal(await page.locator('dialog').count(), 0)
    assert.equal(openai.seen.tokens.length, 1)
    assert.doesNotMatch(JSON.stringify(await context.storageState({ indexedDB: true })), /SECRET-/)

    await page.getByRole('button', { name: 'Using ChatGPT plan' }).click()
    await page.getByRole('button', { name: 'Sign out ChatGPT plan' }).click()
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
    openai.seen.deny = true
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByRole('link', { name: 'Continue with ChatGPT as fox@example.com' }).click()
    await page.getByText('You declined access').waitFor()
  } finally { app.close() }
})
