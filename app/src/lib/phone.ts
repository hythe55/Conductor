/** What the Android app does for the page. See Phone.kt. */
interface Phone {
  readClipboard(): string
  writeClipboard(text: string): boolean
  session(active: boolean): void
  tick(): void
  tailscale(): boolean
  openTailscale(): boolean
}

/** Only in the Android app. */
export const phone = (window as unknown as { ConductorPhone?: Phone }).ConductorPhone

/** Text on the phone's clipboard, and when it was copied (0 when that isn't known). */
export function phoneClipboard(): { text: string; at: number } | null {
  try {
    const found = phone?.readClipboard()
    return found ? JSON.parse(found) : null
  } catch {
    return null
  }
}

/** A tap that's felt, where the device can. */
export function tick() {
  if (phone) phone.tick()
  else navigator.vibrate?.(10)
}

/** Tailscale is off on this phone, so none of its PCs can be reached. */
export function tailscaleOff(): boolean {
  return phone ? !phone.tailscale() : false
}

/** Calls `changed` when this device joins or leaves a network, Tailscale's included. */
export function onNetworkChange(changed: () => void): () => void {
  // Several networks can change at once.
  let timer: number | undefined
  const soon = () => {
    clearTimeout(timer)
    timer = window.setTimeout(changed, 500)
  }
  window.addEventListener('conductornetwork', soon)
  window.addEventListener('online', soon)
  return () => {
    clearTimeout(timer)
    window.removeEventListener('conductornetwork', soon)
    window.removeEventListener('online', soon)
  }
}
