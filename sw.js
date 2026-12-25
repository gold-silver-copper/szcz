// Serves the agent's own source out of IndexedDB, so plain ES module imports
// work on files the agent has just written. Never modified by the agent.
const CACHE = 'szcz-kernel-1'
const SCOPE = new URL(self.registration.scope).pathname
const SHELL = ['./', 'kernel/main.js', 'kernel/store.js', 'kernel/accounts.js', 'kernel/siwc.js', 'kernel/panels.js', 'kernel/style.css', 'seed/manifest.json']
const TYPES = {
  html: 'text/html', js: 'text/javascript', mjs: 'text/javascript', css: 'text/css', json: 'application/json',
  svg: 'image/svg+xml', md: 'text/markdown', txt: 'text/plain', wasm: 'application/wasm', png: 'image/png',
  jpg: 'image/jpeg', webp: 'image/webp', gif: 'image/gif', mp3: 'audio/mpeg', wav: 'audio/wav',
}
// Injected into the agent's pages so the kernel hears about errors even when the page is broken.
const REPORTER = `<script>(() => {
  const report = message => parent.szcz?.report(window, message)
  addEventListener('error', e => report(e.message ? e.message + ' (' + e.filename + ':' + e.lineno + ':' + e.colno + ')' : 'Could not load ' + (e.target.src || e.target.href)), true)
  addEventListener('unhandledrejection', e => report('Unhandled rejection: ' + (e.reason?.stack || e.reason)))
})()</script>`

self.addEventListener('install', event => {
  self.skipWaiting()
  event.waitUntil((async () => {
    const cache = await caches.open(CACHE)
    const seed = await (await fetch('seed/manifest.json', { cache: 'no-cache' })).json()
    await cache.addAll([...SHELL, ...seed.map(path => 'seed/' + path)].map(path => new Request(path, { cache: 'no-cache' })))
  })())
})

self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))

self.addEventListener('fetch', event => {
  const url = new URL(event.request.url)
  if (event.request.method !== 'GET' || url.origin !== location.origin || !url.pathname.startsWith(SCOPE)) return
  const path = decodeURIComponent(url.pathname.slice(SCOPE.length))
  if (path.startsWith('vfs/')) event.respondWith(fromTree(path.slice(4)))
  else if (path === '' || path === 'index.html' || /^(kernel|seed)\//.test(path)) event.respondWith(networkFirst(event.request, url))
})

async function networkFirst(request, url) {
  const cache = await caches.open(CACHE)
  const key = url.origin + url.pathname // never store a query string: it can hold a sign-in code
  try {
    const response = await fetch(request.mode === 'navigate' ? request : new Request(request, { cache: 'no-cache' }))
    if (response.ok) await cache.put(key, response.clone())
    return response
  } catch (error) {
    const cached = await cache.match(key)
    if (cached) return cached
    throw error
  }
}

async function fromTree(path) {
  const slash = path.indexOf('/')
  const name = path.slice(slash + 1)
  const tree = await readTree(path.slice(0, slash))
  let content = tree?.get(name)
  if (content === undefined) return new Response('No such file: ' + name, { status: 404 })
  const extension = name.split('.').pop().toLowerCase()
  if (extension === 'html' && typeof content === 'string') {
    content = /<head[^>]*>/i.test(content) ? content.replace(/<head[^>]*>/i, head => head + REPORTER) : REPORTER + content
  }
  const type = TYPES[extension] ?? (content.type || 'application/octet-stream')
  return new Response(content, {
    headers: { 'content-type': /^(text|application\/json)/.test(type) ? type + '; charset=utf-8' : type, 'cache-control': 'no-store' },
  })
}

function readTree(name) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open('szcz')
    open.onupgradeneeded = () => open.transaction.abort() // the kernel creates the database, not us
    open.onerror = () => reject(open.error)
    open.onsuccess = () => {
      const db = open.result
      const get = db.transaction('trees').objectStore('trees').get(name)
      get.onsuccess = () => { resolve(get.result); db.close() }
      get.onerror = () => { reject(get.error); db.close() }
    }
  })
}

// OpenAI asks apps to keep ChatGPT tokens out of browser storage. They live in
// page memory; this holds them, also only in memory, while the page reloads.
let stash = null
self.addEventListener('message', event => {
  const { type, value } = event.data ?? {}
  if (type === 'claim') event.waitUntil(self.clients.claim())
  if (type === 'stash') {
    stash = value
    event.waitUntil(new Promise(resolve => setTimeout(() => { if (stash === value) stash = null; resolve() }, 20000)))
  }
  if (type === 'take') { event.ports[0].postMessage(stash); stash = null }
})
