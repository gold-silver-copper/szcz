// A tree is a Map of path -> string | Blob. `work` is what the agent edits,
// `live` is what runs, `seed` is what the site shipped. Snapshots are versions of `live`.
let opening
const open = () => opening ??= new Promise((resolve, reject) => {
  const request = indexedDB.open('szcz', 1)
  request.onupgradeneeded = () => {
    request.result.createObjectStore('trees')
    request.result.createObjectStore('kv')
    request.result.createObjectStore('snapshots', { keyPath: 'id', autoIncrement: true })
  }
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

const done = request => new Promise((resolve, reject) => {
  request.onsuccess = () => resolve(request.result)
  request.onerror = () => reject(request.error)
})

async function transact(names, mode, body) {
  const db = await open()
  return new Promise((resolve, reject) => {
    const transaction = db.transaction(names, mode)
    let result
    transaction.oncomplete = () => resolve(result)
    transaction.onerror = transaction.onabort = () => reject(transaction.error)
    body(...names.map(name => transaction.objectStore(name))).then(
      value => { result = value },
      error => { reject(error); try { transaction.abort() } catch {} },
    )
  })
}

export const get = key => transact(['kv'], 'readonly', kv => done(kv.get(key)))
export const set = (key, value) => transact(['kv'], 'readwrite', kv => done(kv.put(value, key)))
export const remove = key => transact(['kv'], 'readwrite', kv => done(kv.delete(key)))
export const tree = name => transact(['trees'], 'readonly', trees => done(trees.get(name)))

export const update = (name, change) => transact(['trees'], 'readwrite', async trees => {
  const current = await done(trees.get(name)) ?? new Map()
  const result = change(current)
  await done(trees.put(current, name))
  return result
})

export const replaceWork = next => transact(['trees'], 'readwrite', trees => done(trees.put(next, 'work')))

export function same(a, b) {
  if (!a || !b || a.size !== b.size) return false
  return [...a].every(([path, content]) => b.has(path) && sameContent(content, b.get(path)))
}

export const sameContent = (a, b) => a === b || (a instanceof Blob && b instanceof Blob && a.size === b.size && a.type === b.type)

export function changes(before, after) {
  const paths = new Set([...before.keys(), ...after.keys()])
  return [...paths].filter(path => !before.has(path) || !after.has(path) || !sameContent(before.get(path), after.get(path))).sort()
}

const KEEP = 40

async function record(snapshots, kv, label, files) {
  const id = await done(snapshots.add({ label, time: Date.now(), tree: files }))
  await done(kv.put(id, 'head'))
  const ids = await done(snapshots.getAllKeys())
  // The first snapshot is the original, and always stays.
  for (const old of ids.slice(1, Math.max(1, ids.length - KEEP + 1))) snapshots.delete(old)
  return id
}

/** Makes `files` what runs, as a new version. */
export const publish = (label, files) => transact(['trees', 'snapshots', 'kv'], 'readwrite', async (trees, snapshots, kv) => {
  trees.put(files, 'live')
  trees.put(files, 'work')
  return record(snapshots, kv, label, files)
})

/** First visit, or a site update for someone who has changed nothing. */
export const plant = (label, seed) => transact(['trees', 'snapshots', 'kv'], 'readwrite', async (trees, snapshots, kv) => {
  for (const name of ['seed', 'live', 'work']) trees.put(seed, name)
  return record(snapshots, kv, label, seed)
})

export const versions = () => transact(['snapshots', 'kv'], 'readonly', async (snapshots, kv) => {
  const [all, head] = [await done(snapshots.getAll()), await done(kv.get('head'))]
  return all.map(({ id, label, time }) => ({ id, label, time, current: id === head })).reverse()
})

export const restore = id => transact(['trees', 'snapshots', 'kv'], 'readwrite', async (trees, snapshots, kv) => {
  const snapshot = await done(snapshots.get(id))
  if (!snapshot) throw new Error('That version is gone')
  trees.put(snapshot.tree, 'live')
  trees.put(snapshot.tree, 'work')
  kv.put(id, 'head')
})

/** Goes back one version after a failed start. `work` keeps the broken code, to be repaired. */
export const stepBack = () => transact(['trees', 'snapshots', 'kv'], 'readwrite', async (trees, snapshots, kv) => {
  const head = await done(kv.get('head'))
  const ids = (await done(snapshots.getAllKeys())).filter(id => id < head)
  if (!ids.length) return null
  const [from, to] = [await done(snapshots.get(head)), await done(snapshots.get(ids.at(-1)))]
  trees.put(to.tree, 'live')
  kv.put(to.id, 'head')
  return { from: from?.label ?? 'unknown', to: to.label }
})

export function normalise(path) {
  const parts = String(path).split('/').filter(part => part && part !== '.')
  if (!parts.length || parts.includes('..')) throw new Error(`Bad path: ${path}`)
  return parts.join('/')
}
