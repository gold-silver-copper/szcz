// Every creature is a whole szcz with a database of its own. The address says
// which one this page is; the first has no name in it. Keys are shared by all.
const LIST = 'szcz.creatures'
const EGG = 'szcz.egg'

export const here = /^[\w-]{1,40}$/.exec(new URLSearchParams(location.search).get('creature') ?? '')?.[0] ?? ''
export const databaseOf = id => id ? `szcz.${id}` : 'szcz'
export const address = (id = here) => location.pathname + (id ? `?creature=${id}` : '')

/** `[{ id, name }]`, the first one first. */
export function creatures() {
  let known = []
  try { known = [JSON.parse(localStorage.getItem(LIST))].flat().filter(one => typeof one?.id === 'string' && typeof one.name === 'string') } catch {}
  for (const id of new Set(['', here])) if (!known.some(one => one.id === id)) known[id ? 'push' : 'unshift']({ id, name: id ? 'Nameless' : 'szcz' })
  return known
}
const keep = list => localStorage.setItem(LIST, JSON.stringify(list))
export const rename = (id, name) => keep([...creatures().filter(one => one.id !== id), { id, name: name.slice(0, 60) }].sort((a, b) => Boolean(a.id) - Boolean(b.id)))
export const forget = id => keep(creatures().filter(one => one.id !== id))

// --- eggs: a name and the files that differ from what the site ships, small enough for a link

const through = async (bytes, stream) => new Uint8Array(await new Response(new Blob([bytes]).stream().pipeThrough(stream)).arrayBuffer())

export async function lay(name, tree, seed) {
  const files = Object.fromEntries([...new Set([...tree.keys(), ...seed.keys()])].filter(path => tree.get(path) !== seed.get(path)).map(path => [path, tree.get(path) ?? null]))
  const bytes = await through(new TextEncoder().encode(JSON.stringify({ name, files })), new CompressionStream('deflate-raw'))
  let text = ''
  for (const byte of bytes) text += String.fromCharCode(byte)
  return btoa(text).replaceAll('+', '-').replaceAll('/', '_').replaceAll('=', '')
}

/** Returns `{ name, tree }`. */
export async function hatch(egg, seed, normalise) {
  let found
  try {
    const bytes = Uint8Array.from(atob(egg.replaceAll('-', '+').replaceAll('_', '/')), letter => letter.charCodeAt(0))
    found = JSON.parse(new TextDecoder().decode(await through(bytes, new DecompressionStream('deflate-raw'))))
    if (typeof found.name !== 'string' || !Object.values(found.files).every(text => text === null || typeof text === 'string')) throw new Error('not an egg')
  } catch { throw new Error('This link is damaged. Ask for it again.') }
  const tree = new Map(seed)
  for (const [path, text] of Object.entries(found.files)) text === null ? tree.delete(path) : tree.set(normalise(path), text)
  return { name: found.name.slice(0, 60), tree }
}

/** Opens a new creature, which hatches from `egg` when its page starts. */
export function bear(egg) {
  sessionStorage.setItem(EGG, egg)
  location.href = address(crypto.randomUUID().slice(0, 8))
}
export function takeEgg() { const egg = sessionStorage.getItem(EGG); sessionStorage.removeItem(EGG); return egg }
