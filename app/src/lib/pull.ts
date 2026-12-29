import { tick } from './phone'

/** How far a finger has to pull for letting go to refresh, and how far the page follows it. */
export const PULL_ENOUGH = 64
const PULL_MOST = 96
const SLOP = 8

/**
 * Pulling down from the top of the page. `onpull` gets how far the page has
 * followed the finger, and 0 when it's let go; `onrefresh` runs when that was
 * far enough.
 */
export function attachPull(opts: { can(): boolean; onpull(distance: number): void; onrefresh(): void }): () => void {
  let start: { x: number; y: number } | null = null
  let distance = 0

  const down = (e: TouchEvent) => {
    const t = e.touches[0]
    start = e.touches.length === 1 && window.scrollY <= 0 && opts.can() ? { x: t.clientX, y: t.clientY } : null
  }
  const move = (e: TouchEvent) => {
    if (!start) return
    const t = e.touches[0]
    const dx = t.clientX - start.x
    const dy = t.clientY - start.y
    if (e.touches.length > 1 || (!distance && (dy < -SLOP || Math.abs(dx) > Math.max(SLOP, dy)))) {
      // Scrolling, or something else.
      start = null
      if (distance) opts.onpull((distance = 0))
      return
    }
    if (dy <= 0 && !distance) return
    // The page mustn't scroll as well.
    if (e.cancelable) e.preventDefault()
    if (dy < SLOP && !distance) return
    const before = distance
    // Gets heavier the further it goes.
    distance = PULL_MOST * (1 - Math.exp(-Math.max(1, dy - SLOP) / PULL_MOST / 1.4))
    if (before < PULL_ENOUGH && distance >= PULL_ENOUGH) tick()
    opts.onpull(distance)
  }
  const up = (e: TouchEvent) => {
    if (!start) return
    start = null
    const enough = e.type === 'touchend' && distance >= PULL_ENOUGH
    if (!distance) return
    distance = 0
    if (enough) opts.onrefresh()
    opts.onpull(0)
  }

  window.addEventListener('touchstart', down, { passive: true })
  window.addEventListener('touchmove', move, { passive: false })
  window.addEventListener('touchend', up)
  window.addEventListener('touchcancel', up)
  return () => {
    window.removeEventListener('touchstart', down)
    window.removeEventListener('touchmove', move)
    window.removeEventListener('touchend', up)
    window.removeEventListener('touchcancel', up)
  }
}
