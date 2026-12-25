// The picture on top is this app's source code, turned on its side: one element
// for each line, from its indentation to its end. It is drawn from the files as
// they are now, so an edit moves it at once, and it sets the page's colour.
const WIDEST = 120

export async function drawSelf(picture, fs) {
  let hash = 0
  let count = 0
  const shown = new Map([...picture.children].map(file => [file.title, file]))
  for (const path of await fs.list()) {
    const text = await fs.read(path)
    if (typeof text !== 'string') continue
    const file = shown.get(path) ?? Object.assign(document.createElement('span'), { title: path })
    shown.delete(path)
    const lines = text.trimEnd().split('\n')
    while (file.childElementCount > lines.length) file.lastChild.remove()
    while (file.childElementCount < lines.length) file.append(document.createElement('i'))
    file.style.flexGrow = lines.length
    file.style.setProperty('--file', count++)
    lines.forEach((line, i) => {
      const start = line.length - line.trimStart().length
      const { style } = file.children[i]
      style.setProperty('--from', Math.min(start, WIDEST) / WIDEST)
      style.setProperty('--size', Math.max(0, Math.min(line.length, WIDEST) - start) / WIDEST)
      for (let j = start; j < line.length; j++) hash = (hash * 31 + line.charCodeAt(j)) >>> 0
    })
    picture.append(file)
  }
  shown.forEach(file => file.remove())
  document.documentElement.style.setProperty('--hue', hash % 360)
}
