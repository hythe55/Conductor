// The phone's back button and gesture, and the browser's: each closes whatever
// opened last, such as a menu, a dialog or the view of a PC. Everything open has
// a history entry of its own, which is how the page hears about going back.

interface Layer {
  close: () => void
}

const layers: Layer[] = []
/** Entries of layers the page closed itself, dropped in a moment unless another layer takes them. */
let spare = 0
/** Dropping entries looks like going back, once. */
let dropping = false
/** Layers that opened while entries were being dropped, which get theirs afterwards. */
let waiting = 0
let timer: number | undefined

const push = () => history.pushState({ layer: true }, '')

function drop() {
  // While others are being dropped, these wait for that to finish.
  if (!spare || dropping) return
  const n = spare
  spare = 0
  dropping = true
  history.go(-n)
}

window.addEventListener('popstate', () => {
  if (dropping) {
    dropping = false
    for (; waiting > 0; waiting--) push()
    if (spare) timer = window.setTimeout(drop)
    return
  }
  layers.pop()?.close()
})

/** Calls `close` when the person goes back. Returns a function for when it closed some other way. */
export function onBack(close: () => void): () => void {
  const layer = { close }
  layers.push(layer)
  if (spare) spare--
  else if (dropping) waiting++
  else push()
  return () => {
    const at = layers.indexOf(layer)
    // Closed by going back, so its entry is gone already.
    if (at < 0) return
    layers.splice(at, 1)
    if (waiting) {
      waiting--
      return
    }
    spare++
    clearTimeout(timer)
    timer = window.setTimeout(drop)
  }
}
