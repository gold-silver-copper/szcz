// A tree is a Map of path -> text. `work` is what the agent edits, `live` is what
// runs, `seed` is what the site shipped. Snapshots are versions of `live`.
import { databaseOf, here } from './creatures.js'

let opening
const open = () => opening ??= new Promise((resolve, reject) => {
  const request = indexedDB.open(databaseOf(here), 1)
  request.onupgradeneeded = () => {
    request.result.createObjectStore('trees')
    request.result.createObjectStore('kv')
    request.result.createObjectStore('snapshots', { keyPath: 'id', autoIncrement: true })
  }
  request.onsuccess = () => {
    request.result.onversionchange = () => request.result.close() // another tab erases everything
    resolve(request.result)
  }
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
const everything = body => transact(['trees', 'snapshots', 'kv'], 'readwrite', body)

export const get = key => transact(['kv'], 'readonly', kv => done(kv.get(key)))
export const set = (key, value) => transact(['kv'], 'readwrite', kv => done(kv.put(value, key)))
export const remove = key => transact(['kv'], 'readwrite', kv => done(kv.delete(key)))
export const tree = name => transact(['trees'], 'readonly', trees => done(trees.get(name)))
export const replaceWork = next => transact(['trees'], 'readwrite', trees => done(trees.put(next, 'work')))

export const updateWork = change => transact(['trees'], 'readwrite', async trees => {
  const work = await done(trees.get('work'))
  const result = change(work)
  trees.put(work, 'work')
  return result
})

export const changes = (before, after) => [...new Set([...before.keys(), ...after.keys()])].filter(path => before.get(path) !== after.get(path)).sort()

/** Whether there is anything to run, whatever a broken version may have put there. */
export const sound = tree => tree instanceof Map && typeof tree.get('app/index.html') === 'string'

const KEEP = 40

/** Makes `files` what runs, as a new version. */
export const publish = (label, files, names = ['live', 'work']) => everything(async (trees, snapshots, kv) => {
  for (const name of names) trees.put(files, name)
  kv.put(await done(snapshots.add({ label, time: Date.now(), tree: files })), 'head')
  const ids = await done(snapshots.getAllKeys())
  // The first snapshot is the original, and always stays.
  for (const old of ids.slice(1, Math.max(1, ids.length - KEEP + 1))) snapshots.delete(old)
})

/** What the site ships: on the first visit, as an update, or to start over. */
export const plant = (label, seed) => publish(label, seed, ['seed', 'live', 'work'])

export const versions = () => transact(['snapshots', 'kv'], 'readonly', async (snapshots, kv) => {
  const [all, head] = [await done(snapshots.getAll()), await done(kv.get('head'))]
  return all.map(({ id, label, time }) => ({ id, label, time, current: id === head })).reverse()
})

export const restore = id => everything(async (trees, snapshots, kv) => {
  const { tree } = await done(snapshots.get(id))
  for (const name of ['live', 'work']) trees.put(tree, name)
  kv.put(id, 'head')
})

/** Goes back to the last sound version after a failed start. `work` keeps the broken code, to be repaired. */
export const stepBack = () => everything(async (trees, snapshots, kv) => {
  const all = await done(snapshots.getAll())
  const head = await done(kv.get('head'))
  const from = all.findIndex(({ id }) => id === head)
  const to = all.slice(0, Math.max(from, 0)).findLast(({ tree }) => sound(tree))
  if (!to) return null
  trees.put(to.tree, 'live')
  kv.put(to.id, 'head')
  return { from: all[from].label, to: to.label }
})

/** Deletes all of it, even if it cannot be opened any more. */
export async function erase(ids) {
  if (ids.includes(here)) (await opening?.catch(() => null))?.close()
  for (const id of ids) await done(indexedDB.deleteDatabase(databaseOf(id)))
}

export function normalise(path) {
  const parts = String(path).split('/').filter(part => part && part !== '.')
  if (!parts.length || parts.includes('..')) throw new Error(`Bad path: ${path}`)
  return parts.join('/')
}
