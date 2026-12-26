// Serves the agent's own source out of IndexedDB, so plain ES module imports
// work on files the agent has just written. Never modified by the agent.
const CACHE = 'szcz'
const SCOPE = new URL(self.registration.scope).pathname
const TYPES = { html: 'text/html', js: 'text/javascript', css: 'text/css', json: 'application/json', svg: 'image/svg+xml' }
// Injected into the agent's pages so the kernel hears about errors even when the page is broken.
const REPORTER = `<script>(() => {
  const report = message => parent.szcz?.report(window, message)
  addEventListener('error', e => report(e.message ? e.message + ' (' + e.filename + ':' + e.lineno + ':' + e.colno + ')' : 'Could not load ' + (e.target.src || e.target.href)), true)
  addEventListener('unhandledrejection', e => report('Unhandled rejection: ' + (e.reason?.stack || e.reason)))
})()</script>`

self.addEventListener('install', () => self.skipWaiting())
self.addEventListener('activate', event => event.waitUntil(self.clients.claim()))
// A forced reload leaves the page without its service worker until it asks.
self.addEventListener('message', event => event.waitUntil(self.clients.claim()))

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
    // A new address each time, because the CDN in front may hold an old copy.
    const response = await fetch(request.mode === 'navigate' ? request : `${key}?${Date.now()}`, { cache: 'no-cache' })
    if (response.ok) await cache.put(key, response.clone())
    return response
  } catch (error) {
    const cached = await cache.match(key)
    if (cached) return cached
    throw error
  }
}

async function fromTree(path) {
  const [database, which, ...rest] = path.split('/')
  const name = rest.join('/')
  const tree = await readTree(database, which)
  let text = tree?.get(name)
  if (text === undefined) return new Response('No such file: ' + name, { status: 404 })
  const extension = name.split('.').pop().toLowerCase()
  if (extension === 'html') text = /<head[^>]*>/i.test(text) ? text.replace(/<head[^>]*>/i, head => head + REPORTER) : REPORTER + text
  return new Response(text, { headers: { 'content-type': `${TYPES[extension] ?? 'text/plain'}; charset=utf-8`, 'cache-control': 'no-store' } })
}

function readTree(database, name) {
  return new Promise((resolve, reject) => {
    const open = indexedDB.open(database)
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
