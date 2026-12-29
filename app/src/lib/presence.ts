import type { Device, HostInfo } from './types.ts'

/** Times in a row a PC has to go unanswered before it counts as offline. */
export const MISSES = 2

/** What this device found out about a PC in one look around. */
export interface Look {
  /** The PC as another PC listed it just now, or as it was last known. */
  device: Device
  /** `device` comes from a list made just now, rather than from memory. */
  listed: boolean
  /** What the PC answered this device itself, or null when it didn't. */
  answer: HostInfo | null
  /** How it showed before. */
  before?: Device
  /** Looks in a row it hadn't answered, before this one. */
  misses: number
}

/**
 * How a PC shows after a look around. Its own answer counts most: the PC that
 * made the list may have trouble reaching it, or have heard from Tailscale
 * late. One lost answer doesn't make it offline.
 */
export function judge({ device, listed, answer, before, misses }: Look): { device: Device; misses: number } {
  const known = { ...device, checking: false }
  if (answer) {
    return {
      device: { ...known, host: answer, online: true, silent: false, lastSeen: undefined, wake: answer.wake ?? device.wake },
      misses: 0,
    }
  }
  if (listed && device.host) return { device: known, misses: 0 }
  misses++
  if (before?.host && misses < MISSES) return { device: { ...known, host: before.host, online: true, silent: false }, misses }
  // Just opened, with nobody to say how it is. The phone's Tailscale may still be connecting.
  if (before?.checking && !listed && misses < MISSES) return { device: { ...known, host: null, checking: true }, misses }
  // Without a list, all that's known is that it didn't answer.
  return { device: { ...known, host: null, silent: listed ? device.silent : true }, misses }
}
