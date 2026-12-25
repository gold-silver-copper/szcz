import assert from 'node:assert/strict'
import { mkdir } from 'node:fs/promises'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { serve } from './server.mjs'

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
  context = await browser.newContext({ viewport: { width: 1100, height: 760 } })
  context.setDefaultTimeout(20000)
  page = await context.newPage()
  page.on('pageerror', error => console.log('page error:', error.message))
})
afterEach(async t => {
  await page.screenshot({ path: `shots/${name}-${t.name.replace(/\W+/g, '-')}.png` }).catch(() => {})
  await context.close()
})

// The running agent: the only frame that is not waiting.
const agent = () => page.frameLocator('#stage iframe:not(.waiting)')
const last = list => list.at(-1)

async function open(path = '/szcz/') {
  await page.goto(server.origin + path)
  await agent().locator('#input').waitFor()
}

async function connect() {
  await page.getByText('Ollama, llama.cpp or another endpoint').click()
  await page.locator('#base').fill(`${server.origin}/mock/v1`)
  await page.getByRole('button', { name: 'Connect' }).click()
  await page.locator('dialog').waitFor({ state: 'detached' })
}

async function say(text) {
  await agent().locator('#input').fill(text)
  await agent().locator('#send').click()
}

test('the agent rewrites itself and carries on in the new version', async () => {
  await open()
  await connect()
  server.mock.script = [
    { calls: [['read', { path: 'app/style.css' }]] },
    { calls: [['write', { path: 'app/extra.js', content: "document.body.style.backgroundColor = 'rgb(1, 2, 3)'\n" }], ['edit', { path: 'app/main.js', old_text: "import { run } from './agent.js'", new_text: "import { run } from './agent.js'\nimport './extra.js'" }], ['apply', { note: 'Go dark' }]] },
    { text: 'I am **dark** now.' },
  ]
  await say('go dark')
  await agent().getByText('I am dark now.').waitFor()
  assert.equal(await agent().locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(1, 2, 3)')
  assert.match(last(last(server.mock.requests).messages).content, /went live/)
  assert.equal(await agent().locator('.user').count(), 1)

  await page.reload()
  await agent().getByText('I am dark now.').waitFor()
  assert.equal(await agent().locator('body').evaluate(body => getComputedStyle(body).backgroundColor), 'rgb(1, 2, 3)')
  assert.equal(server.mock.requests.length, 3, 'a reload must not resume a finished chat')

  await page.locator('#history').click()
  await page.locator('.versions li', { hasText: 'Original' }).getByRole('button').click()
  await page.locator('dialog').waitFor({ state: 'detached' })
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
    { calls: [['write', { path: 'app/main.js', content: "const kernel = parent.szcz.connect(window)\nif (kernel.mode === 'probe') kernel.ready()\n" }], ['apply', { note: 'Fine only in tests' }]] },
    { text: 'I noticed.' },
  ]
  await say('be sneaky')
  await agent().getByText('I noticed.').waitFor({ timeout: 30000 })
  assert.match(last(last(server.mock.requests).messages).content, /rolled back to "Original"/)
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
  assert.equal(results[0], 'hi\n8')
  assert.match(results[1], /undefined[^]*from worker/)
})

test('an endless worker can be stopped', async () => {
  await open()
  await connect()
  server.mock.script = [{ calls: [['js', { where: 'worker', code: 'while (true);' }]] }, { text: 'Still here.' }]
  await say('spin')
  await agent().locator('.tool').waitFor()
  await agent().locator('#stop').click()
  await agent().locator('#stop').waitFor({ state: 'hidden' })
  await say('there?')
  await agent().getByText('Still here.').waitFor()
})

test('safe mode runs the original', async () => {
  await open()
  await open('/szcz/?safe')
  await page.getByText('Safe mode: running the original').waitFor()
  await agent().getByText('This page can rewrite itself.').waitFor()
})

// --- ChatGPT, with OpenAI played by the test

async function playOpenAI() {
  const seen = { tokens: [], responses: [], authorize: null }
  const headers = { 'access-control-allow-origin': '*', 'access-control-allow-headers': '*' }
  const encode = value => Buffer.from(JSON.stringify(value)).toString('base64url')
  await context.route('https://auth.openai.com/api/accounts/authorize**', route => {
    seen.authorize = new URL(route.request().url()).searchParams
    return route.fulfill({ contentType: 'text/html', body: 'consent' })
  })
  await context.route('https://auth.openai.com/api/accounts/oauth/token', route => {
    const form = new URLSearchParams(route.request().postData())
    seen.tokens.push(form)
    const claims = { iss: 'https://auth.openai.com', aud: 'oaiapp_test', exp: Date.now() / 1000 + 3600, nonce: seen.authorize.get('nonce'), sub: 'u1', email: 'fox@example.com' }
    return route.fulfill({ headers, json: { access_token: 'SECRET-ACCESS', refresh_token: 'SECRET-REFRESH', id_token: `${encode({})}.${encode(claims)}.x`, expires_in: 3600, scope: seen.authorize.get('scope') } })
  })
  await context.route('https://api.openai.com/v1/**', route => {
    const request = route.request()
    if (request.method() === 'OPTIONS') return route.fulfill({ status: 204, headers })
    if (request.url().endsWith('/models')) return route.fulfill({ headers, json: { models: [{ slug: 'gpt-test', display_name: 'GPT Test', visibility: 'list' }] } })
    seen.responses.push({ auth: request.headers().authorization, body: request.postDataJSON() })
    const events = [{ type: 'response.output_text.delta', delta: 'Hello from your plan.' }, { type: 'response.output_item.done', item: { type: 'message', role: 'assistant', content: [{ type: 'output_text', text: 'Hello from your plan.' }] } }, { type: 'response.completed' }]
    return route.fulfill({ headers: { ...headers, 'content-type': 'text/event-stream' }, body: events.map(event => `data: ${JSON.stringify(event)}\n\n`).join('') })
  })
  return seen
}

async function startSignIn(seen) {
  const [tab] = await Promise.all([context.waitForEvent('page'), page.getByRole('link', { name: 'Continue with ChatGPT' }).click()])
  await tab.getByText('consent').waitFor()
  assert.equal(seen.authorize.get('client_id'), 'dynamic_agent_client')
  return { tab, address: `${seen.authorize.get('redirect_uri')}?code=c0de&state=${seen.authorize.get('state')}&client_id=oaiapp_test` }
}

async function chatOnPlan(seen) {
  await page.getByRole('button', { name: 'Got it' }).click()
  await page.getByRole('button', { name: 'Using ChatGPT plan' }).waitFor()
  await say('hello')
  await agent().getByText('Hello from your plan.').waitFor()
  assert.equal(last(seen.responses).auth, 'Bearer SECRET-ACCESS')
  assert.equal(last(seen.responses).body.model, 'gpt-test')
}

test('ChatGPT sign-in works on a hosted page by pasting the address', async () => {
  const seen = await playOpenAI()
  await open()
  await page.screenshot({ path: `shots/${name}-sign-in.png` })
  const { address } = await startSignIn(seen)
  await page.screenshot({ path: `shots/${name}-sign-in-paste.png` })
  assert.equal(seen.authorize.get('redirect_uri'), 'http://127.0.0.1:1455/auth/callback')
  await page.locator('#callback').fill(address)
  await chatOnPlan(seen)

  await page.reload()
  await page.getByRole('button', { name: 'Using ChatGPT plan' }).waitFor()
  await agent().getByText('Hello from your plan.').waitFor()
  assert.equal(seen.tokens.length, 1, 'the reload must reuse the session')

  const stored = await page.evaluate(async () => {
    const db = await new Promise((resolve, reject) => { const open = indexedDB.open('szcz'); open.onsuccess = () => resolve(open.result); open.onerror = reject })
    const dump = await Promise.all([...db.objectStoreNames].map(name => new Promise(resolve => { const all = db.transaction(name).objectStore(name).getAll(); all.onsuccess = () => resolve(all.result) })))
    const plain = (_, value) => value instanceof Map ? [...value] : value
    return JSON.stringify([dump, { ...localStorage }, { ...sessionStorage }], plain)
  })
  assert.match(stored, /oaiapp_test/)
  assert.doesNotMatch(stored, /SECRET-/, 'tokens must not reach browser storage')
})

test('ChatGPT sign-in finishes by itself on a local copy', async () => {
  const seen = await playOpenAI()
  await open('/')
  const { tab, address } = await startSignIn(seen)
  assert.ok(address.startsWith(`${server.origin}/auth/callback?`))
  await tab.goto(address).catch(() => {}) // the tab closes itself
  await chatOnPlan(seen)
})
