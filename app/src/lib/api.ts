import { Problem } from './errors'
import type { Device, HostInfo, PowerAction, PowerSchedule, WakeAdapter, WakeInfo } from './types'

/** The PC didn't answer at all. */
export class Unreachable extends Problem {}
/** The PC is there, but can't answer yet, such as just after it woke. */
export class NotReady extends Problem {}
/** Someone at the PC didn't let this device in, or nobody answered. */
export class Refused extends Problem {}

/** Base URL of a host's API. Empty string means the host serving this page. */
export type HostUrl = string

/** `refusal` is a status whose body is a sentence for people, thrown as {@link Refused}. */
async function request<T>(url: string, init?: RequestInit, refusal?: number): Promise<T> {
  let res: Response
  try {
    res = await fetch(url, { ...init, signal: init?.signal ?? AbortSignal.timeout(8000) })
  } catch (e) {
    throw new Unreachable(
      "Couldn't reach this PC. It may be off, asleep, or not on your tailnet.",
      e instanceof Error ? e.message : String(e),
    )
  }
  const detail = async () => `${res.status} ${res.statusText}: ${(await res.text().catch(() => '')).trim()}`
  if (res.status === refusal) throw new Refused((await res.text().catch(() => '')).trim() || 'It wasn’t allowed.')
  if (res.status === 403) {
    throw new Problem(
      "This device isn't allowed to control that PC. Both need to be signed in to the same Tailscale account.",
      await detail(),
    )
  }
  if (res.status === 503) throw new NotReady('That PC isn’t ready yet. Try again in a moment.', await detail())
  if (!res.ok) throw new Problem("That PC couldn't handle the request. Try again, or restart it.", await detail())
  if (res.status === 204) return undefined as T
  return res.json() as Promise<T>
}

export function hostInfo(host: HostUrl): Promise<HostInfo> {
  return request(`${host}/api/info`)
}

export function devices(host: HostUrl): Promise<Device[]> {
  return request(`${host}/api/devices`, { signal: AbortSignal.timeout(7000) })
}

/** The host's details if it answers soon, or null. */
export function probe(host: HostUrl): Promise<HostInfo | null> {
  return request<HostInfo>(`${host}/api/info`, { signal: AbortSignal.timeout(4000), cache: 'no-store' }).catch(() => null)
}

export const PORT = 4280
/** How long a host that asks waits for someone at the PC to answer. */
export const ASK_WAIT_SECS = 30

/** Where to reach a device's API from this page. */
export function deviceUrl(d: Device): HostUrl {
  // The host serving this page (or the dev server's proxy to it) is reachable
  // at the page's own origin. The desktop app's origin has no port.
  if (d.isSelf && location.port !== '') return ''
  return `http://${d.address}:${PORT}`
}

export interface SessionOptions {
  display?: string
  maxWidth?: number
  maxHeight?: number
  /**
   * On a slow connection, send fewer frames at full size, keeping text sharp,
   * rather than smaller ones at the full frame rate. Only for hosts with `sharp`.
   */
  sharp?: boolean
}

/** With `asks`, someone at the PC may first have to allow it. */
export async function createSession(host: HostUrl, sdp: string, opts: SessionOptions, asks = false): Promise<string> {
  const res = await request<{ sdp: string }>(
    `${host}/api/session`,
    {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ sdp, ...opts }),
      signal: AbortSignal.timeout(asks ? (ASK_WAIT_SECS + 15) * 1000 : 8000),
    },
    409,
  )
  return res.sdp
}

function post<T>(url: string, body: unknown): Promise<T> {
  return request(url, { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify(body) })
}

/**
 * Whether the PC answers at all right now. That includes refusing, as it can
 * for a moment after waking up, before Tailscale there knows who's asking.
 */
export async function reachable(host: HostUrl): Promise<boolean> {
  try {
    await fetch(`${host}/api/info`, { mode: 'no-cors', cache: 'no-store', signal: AbortSignal.timeout(3000) })
    return true
  } catch {
    return false
  }
}

/** Turns on the screen of a PC that just woke, and keeps it awake for a few minutes. Hosts from 0.1.24. */
export function wakeScreen(host: HostUrl): Promise<void> {
  return post(`${host}/api/wake/screen`, {})
}

export function power(host: HostUrl, action: PowerAction): Promise<void> {
  return post(`${host}/api/power`, { action })
}

/** Replaces the PC's schedule, and returns it as saved. */
export function setSchedule(host: HostUrl, schedule: PowerSchedule[]): Promise<PowerSchedule[]> {
  return post(`${host}/api/schedule`, { schedule })
}

/** Asks `host` to send wake packets to another PC on its network. */
export function wake(host: HostUrl, adapters: WakeAdapter[]): Promise<void> {
  return post(`${host}/api/wake`, { adapters })
}

/** Tells a PC that just woke from a test that waking it works. */
export function confirmWake(host: HostUrl): Promise<WakeInfo> {
  return post(`${host}/api/wake/confirm`, {})
}
