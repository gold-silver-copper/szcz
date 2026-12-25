import assert from 'node:assert/strict'
import { mkdir, mkdtemp } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { after, afterEach, before, beforeEach, test } from 'node:test'
import playwright from 'playwright'
import { serve as serveLocal } from '../szcz.js'
import { playOpenAI } from './openai.mjs'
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
  await agent().locator('#input').press('Enter')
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
  server.mock.script = [{ text: 'No click needed.' }]
  await page.keyboard.type('hello')
  await page.keyboard.press('Enter')
  await agent().getByText('No click needed.').waitFor()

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
  await agent().getByText('Working...').waitFor()
  await page.keyboard.press('Escape')
  await agent().locator('#stop').waitFor({ state: 'hidden' })
  await say('there?')
  await agent().getByText('Still here.').waitFor()
})

test('tool blocks show how it went, and open with ctrl+o', async () => {
  await open()
  await connect()
  server.mock.script = [
    { text: 'Looking at my **style** first, then `main.js`.', calls: [['read', { path: 'app/style.css' }], ['read', { path: 'app/nope.js' }], ['js', { where: 'page', code: "for (let i = 1; i < 9; i++) console.log('line ' + i)\nreturn 'end'" }], ['edit', { path: 'app/prompt.js', old_text: 'be bold', new_text: 'be brave' }]] },
    { text: '## Done\n\n- one\n- two\n\n```js\nconst fox = 1\n```' },
  ]
  await say('show me your blocks')
  await agent().getByText('Done').waitFor()
  const tool = agent().locator('.tool')
  assert.deepEqual(await tool.evaluateAll(all => all.map(node => node.className)), ['tool success', 'tool failure', 'tool success', 'tool success'])
  assert.match(await tool.nth(2).innerText(), /4 earlier lines[^]*end[^]*Took/)
  await page.screenshot({ path: `shots/${name}-blocks.png` })
  await page.emulateMedia({ colorScheme: 'dark' })
  await page.screenshot({ path: `shots/${name}-blocks-dark.png` })
  await page.keyboard.press('Control+o')
  await tool.nth(2).getByText('line 1').waitFor()
  assert.match(await tool.nth(0).innerText(), /color-scheme/)
  await page.keyboard.press('Control+o')
  await agent().locator('#new').click()
  await page.screenshot({ path: `shots/${name}-start-dark.png` })
})

test('safe mode runs the original', async () => {
  await open()
  await open('/szcz/?safe')
  await page.getByText('Safe mode: running the original').waitFor()
  await agent().getByText('This page can rewrite itself.').waitFor()
})

test('a hosted page explains how to use a ChatGPT plan', async () => {
  await open()
  await page.getByText('npx github:gold-silver-copper/szcz').waitFor()
  assert.equal(await page.getByRole('link', { name: 'Continue with ChatGPT' }).count(), 0)
})

test('ChatGPT sign-in is one click on a local copy, and lasts', async () => {
  const openai = playOpenAI()
  server.mock.approve = openai.approve
  const app = await serveLocal({ port: 0, directory: await mkdtemp(join(tmpdir(), 'szcz-')), request: openai.request, authorize: `${server.origin}/authorize` })
  try {
    await page.goto(app.origin)
    await page.getByRole('link', { name: 'Continue with ChatGPT' }).click()
    await page.getByRole('button', { name: 'Got it' }).click()
    await page.getByRole('button', { name: 'Using ChatGPT plan' }).waitFor()
    await say('hello')
    await agent().getByText('Hello from your plan.').waitFor()
    assert.equal(openai.seen.bodies[0].model, 'gpt-test')
    assert.equal(openai.seen.bodies[0].tools[0].type, 'namespace')

    await page.close()
    page = await context.newPage()
    await page.goto(app.origin)
    await page.getByRole('button', { name: 'Using ChatGPT plan' }).waitFor()
    await agent().getByText('Hello from your plan.').waitFor()
    assert.equal(await page.locator('dialog').count(), 0)
    assert.equal(openai.seen.tokens.length, 1)
    assert.doesNotMatch(JSON.stringify(await context.storageState({ indexedDB: true })), /SECRET-/)

    await page.getByRole('button', { name: 'Using ChatGPT plan' }).click()
    await page.getByRole('button', { name: 'Sign out' }).click()
    await page.getByRole('button', { name: 'Sign in', exact: true }).waitFor()
    openai.seen.deny = true
    await page.getByRole('button', { name: 'Sign in', exact: true }).click()
    await page.getByRole('link', { name: 'Continue with ChatGPT as fox@example.com' }).click()
    await page.getByText('You declined access').waitFor()
  } finally { app.close() }
})
