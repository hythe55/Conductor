import { Channel, invoke, type InvokeArgs, type InvokeOptions } from '@tauri-apps/api/core'
import { android, toBase64 } from './android'
import { devices as fetchDevices, PORT, Unreachable } from './api'
import { Problem, toProblem } from './errors'
import type { FileSink } from './files'
import { phone } from './phone'
import type { ControlStatus, Device, NearbyPc, WakeAdapter } from './types'

/** Running inside the Conductor app rather than a browser. */
export const isApp = '__TAURI_INTERNALS__' in window
/** The Windows app, which can read the tailnet and host this PC. */
export const isDesktopApp = isApp && /Windows/.test(navigator.userAgent)
/** The phone app. Phones can't read the tailnet, so it asks one of the owner's PCs. */
export const isPhoneApp = isApp && !isDesktopApp

const PCS_KEY = 'conductor.pcs'
const DEVICES_KEY = 'conductor.devices'

/**
 * The devices last listed, so they show straight away, and can be woken when
 * every PC that could list them is asleep. Never says any of them is online.
 */
export function rememberedDevices(): Device[] {
  try {
    // Before 0.1.24, only those that can be woken were remembered.
    const saved: unknown = JSON.parse(
      localStorage.getItem(DEVICES_KEY) ?? localStorage.getItem('conductor.wakeDevices') ?? '[]',
    )
    if (!Array.isArray(saved)) return []
    return saved
      .filter((d) => d && typeof d.id === 'string' && typeof d.name === 'string' && typeof d.address === 'string')
      .map((d) => ({
        id: d.id,
        name: d.name,
        dnsName: typeof d.dnsName === 'string' ? d.dnsName : '',
        address: d.address,
        os: typeof d.os === 'string' ? d.os : 'windows',
        online: false,
        host: null,
        wake: Array.isArray(d.wake?.adapters) ? d.wake : undefined,
        isSelf: false,
        isYou: false,
      }))
  } catch {
    return []
  }
}

/** Only the phone app needs them: elsewhere, the PC the page comes from always answers. */
export function rememberDevices(list: Device[]) {
  if (!isPhoneApp) return
  try {
    const known = list.map(({ id, name, dnsName, address, os, wake }) => ({ id, name, dnsName, address, os, wake }))
    localStorage.setItem(DEVICES_KEY, JSON.stringify(known))
  } catch {
    // The app still works while a PC is online.
  }
}

/** PCs the phone app can ask for the device list, the one that answered last first. */
export function knownPcs(): string[] {
  try {
    const pcs = JSON.parse(localStorage.getItem(PCS_KEY) ?? '[]')
    return Array.isArray(pcs) ? pcs.filter((p) => typeof p === 'string') : []
  } catch {
    return []
  }
}

function rememberPcs(pcs: string[]) {
  try {
    localStorage.setItem(PCS_KEY, JSON.stringify([...new Set(pcs)]))
  } catch {
    // Asked for again next time.
  }
}

/** Remembers `pc`, which just answered with `list`, and the other PCs on it, for next time. */
function rememberAnswer(pc: string, list: Device[]) {
  const others = list.filter((d) => d.host && !d.isYou).map((d) => d.address)
  rememberPcs([pc, ...others, ...knownPcs()].slice(0, 16))
}

/** Asks `pc` (a name or tailnet address) for the device list. */
export async function devicesFrom(pc: string): Promise<Device[]> {
  const list = await fetchDevices(`http://${pc}:${PORT}`)
  rememberAnswer(pc, list)
  return list
}

/**
 * Asks all of `pcs` for the device list at once, since a PC that's asleep takes
 * seconds to give up on, and takes the first answer. When none answers, says
 * `unreachable`, with what went wrong with each.
 */
async function firstAnswer(pcs: string[], unreachable: string): Promise<Device[]> {
  const asks = pcs.map(async (pc) => ({ pc, list: await fetchDevices(`http://${pc}:${PORT}`) }))
  try {
    const { pc, list } = await Promise.any(asks)
    rememberAnswer(pc, list)
    return list
  } catch (e) {
    const errors: unknown[] = e instanceof AggregateError ? e.errors : [e]
    const other = errors.find((x) => !(x instanceof Unreachable))
    if (other) throw toProblem(other, 'Couldn’t get the list of devices.')
    throw new Problem(unreachable, errors.map((x) => (x as Unreachable).details).join('\n'))
  }
}

async function devicesFromKnownPcs(): Promise<Device[]> {
  const pcs = knownPcs()
  if (pcs.length === 0) throw new Problem('Enter the name of a PC that runs Conductor.')
  return firstAnswer(
    pcs,
    pcs.length === 1
      ? `Couldn’t reach ${pcs[0]}. It may be off, asleep, or not on your tailnet.`
      : 'Couldn’t reach any of your PCs. They may be off, asleep, or not on your tailnet.',
  )
}

/** Android's local network permission, which looking on the Wi-Fi needs. See LocalNetwork.kt. */
interface LocalNetwork {
  allowed(): boolean
  ask(): void
  /** Checks physical Wi-Fi/Ethernet networks, excluding the Tailscale VPN. */
  canWake(adapters: string): boolean
  /** Answers with a `conductorwake` event: `id`, and `error` when nothing could be sent. */
  wake(id: number, adapters: string): void
}

const localNetwork = (window as unknown as { ConductorNetwork?: LocalNetwork }).ConductorNetwork

/** Asks for the local network permission if it's needed. True once it's given. */
function allowLocalNetwork(): Promise<boolean> {
  const permission = localNetwork
  if (!permission || permission.allowed()) return Promise.resolve(true)
  return new Promise((resolve) => {
    const answered = () => {
      window.removeEventListener('conductorlocalnetwork', answered)
      resolve(permission.allowed())
    }
    window.addEventListener('conductorlocalnetwork', answered)
    permission.ask()
  })
}

/** Whether this Android device can send Wake-on-LAN to the target's subnet. */
export function canWakeLocally(adapters: WakeAdapter[]): boolean {
  if (!isPhoneApp || !localNetwork) return false
  try {
    return localNetwork.canWake(JSON.stringify(adapters))
  } catch {
    return false
  }
}

/** Sends Wake-on-LAN directly over Android's Wi-Fi/Ethernet interface. */
export async function wakeLocally(adapters: WakeAdapter[]): Promise<void> {
  if (!localNetwork || !(await allowLocalNetwork())) {
    throw new Problem('Conductor needs local network access to wake this PC directly.')
  }
  const network = localNetwork
  const id = ++lastWake
  const error = await new Promise<string>((resolve) => {
    const heard = (e: Event) => {
      const answer = (e as CustomEvent<{ id: number; error: string }>).detail
      if (answer.id !== id) return
      window.removeEventListener('conductorwake', heard)
      resolve(answer.error)
    }
    window.addEventListener('conductorwake', heard)
    network.wake(id, JSON.stringify(adapters))
  })
  if (error) throw new Problem(error)
}

let lastWake = 0

/** Updating the phone app from its GitHub releases. See AppUpdate.kt. */
interface AppUpdate {
  version(): string
  install(version: string): void
}

const appUpdate = (window as unknown as { ConductorUpdate?: AppUpdate }).ConductorUpdate

let latest: Promise<string | null> | null = null

/** A newer version of the phone app with an APK out, or null. Null anywhere but the phone app. Asked once a run. */
export function newerPhoneApp(): Promise<string | null> {
  latest ??= findNewerPhoneApp()
  return latest
}

async function findNewerPhoneApp(): Promise<string | null> {
  if (!appUpdate) return null
  try {
    const res = await fetch('https://api.github.com/repos/hythe55/Conductor/releases/latest', {
      signal: AbortSignal.timeout(10_000),
    })
    if (!res.ok) return null
    const release: { tag_name?: string; assets?: { name: string }[] } = await res.json()
    const version = release.tag_name?.replace(/^v/, '') ?? ''
    if (!/^\d+\.\d+\.\d+$/.test(version)) return null
    // The phone app is added to a release a while after the PC app.
    if (!release.assets?.some((a) => a.name === `Conductor_${version}_android-arm64.apk`)) return null
    return isNewer(version, appUpdate.version()) ? version : null
  } catch {
    return null
  }
}

function isNewer(version: string, than: string): boolean {
  const a = version.split('.').map(Number)
  const b = than.split('.').map(Number)
  for (let i = 0; i < 3; i++) if ((a[i] ?? 0) !== (b[i] ?? 0)) return (a[i] ?? 0) > (b[i] ?? 0)
  return false
}

/** Downloads `version` of the phone app and opens Android's installer, which asks before installing. */
export function installPhoneApp(version: string): Promise<void> {
  const updater = appUpdate
  if (!updater) return Promise.resolve()
  return new Promise((resolve, reject) => {
    const heard = (e: Event) => {
      window.removeEventListener('conductorupdate', heard)
      const result = (e as CustomEvent<{ state: string; message?: string }>).detail
      if (result.state === 'installing') resolve()
      else reject(new Problem(`Couldn’t download Conductor ${version}.`, result.message))
    }
    window.addEventListener('conductorupdate', heard)
    updater.install(version)
  })
}

/** PCs that answer on the phone's Wi-Fi. None anywhere but the phone app. */
export async function nearbyPcs(): Promise<NearbyPc[]> {
  if (!isPhoneApp) return []
  if (!(await allowLocalNetwork())) {
    throw new Problem(
      'Conductor needs permission to look for PCs on this Wi-Fi. If Android doesn’t ask, allow Nearby devices in Conductor’s app settings.',
    )
  }
  try {
    return await invoke<NearbyPc[]>('nearby_pcs')
  } catch (e) {
    throw new Problem('Couldn’t look for PCs on this Wi-Fi.', String(e))
  }
}

/** Asks PCs found on the phone's Wi-Fi for the device list. They're reached over Tailscale, like any other. */
export function devicesFromNearby(found: NearbyPc[]): Promise<Device[]> {
  return firstAnswer(
    found.map((pc) => pc.address),
    found.length === 1
      ? `Found ${found[0].name} on this Wi-Fi, but couldn’t reach it over Tailscale. Check that Tailscale is on.`
      : 'Found your PCs on this Wi-Fi, but couldn’t reach them over Tailscale. Check that Tailscale is on.',
  )
}

async function call<T>(cmd: string, args?: InvokeArgs, options?: InvokeOptions): Promise<T> {
  try {
    return await invoke<T>(cmd, args, options)
  } catch (e) {
    throw toProblem(e, 'Something went wrong inside Conductor. Restart the app and try again.')
  }
}

/** The owner's PCs. The device this runs on is marked `isYou`. */
export function listDevices(): Promise<Device[]> {
  if (isDesktopApp) return call('devices')
  if (isPhoneApp) return devicesFromKnownPcs()
  return fetchDevices('')
}

/** Hosting state of this PC, or null when it can't host (browser, phone, no service). */
export function hostStatus(): Promise<ControlStatus | null> {
  if (!isDesktopApp) return Promise.resolve(null)
  return call('host_status')
}

export function setHosting(enabled: boolean): Promise<ControlStatus> {
  return call('set_hosting', { enabled })
}

export function setAutoUpdate(enabled: boolean): Promise<ControlStatus> {
  return call('set_auto_update', { enabled })
}

export function setPreviews(enabled: boolean): Promise<ControlStatus> {
  return call('set_previews', { enabled })
}

export function setAsk(enabled: boolean): Promise<ControlStatus> {
  return call('set_ask', { enabled })
}

export function setNearby(enabled: boolean): Promise<ControlStatus> {
  return call('set_nearby', { enabled })
}

export function checkForUpdates(): Promise<ControlStatus> {
  return call('check_for_updates')
}

/** Closes the app while the update installs; the service opens it again afterwards. */
export function installUpdate(): Promise<ControlStatus> {
  return call('install_update')
}

/** Text on this device's clipboard, where it can be read without asking. Null in browsers. */
export function readClipboard(): Promise<string | null> {
  if (!isDesktopApp) return Promise.resolve(null)
  return invoke<string | null>('read_clipboard').catch(() => null)
}

/** Puts text on this device's clipboard. Browsers only allow it while the page has focus. */
export async function writeClipboard(text: string): Promise<boolean> {
  if (isDesktopApp) return invoke('write_clipboard', { text }).then(
    () => true,
    () => false,
  )
  if (phone) return phone.writeClipboard(text)
  try {
    await navigator.clipboard.writeText(text)
    return true
  } catch {
    // Plain-http pages have no clipboard API, but a copy command works shortly after a key press.
    let copied = false
    const onCopy = (e: ClipboardEvent) => {
      e.clipboardData?.setData('text/plain', text)
      e.preventDefault()
      copied = true
    }
    document.addEventListener('copy', onCopy)
    try {
      document.execCommand('copy')
    } catch {
      // Not allowed right now.
    }
    document.removeEventListener('copy', onCopy)
    return copied
  }
}

/** Whether pictures can be put on this device's clipboard. Browsers only allow it on https pages. */
export const canCopyImages =
  isDesktopApp || (window.isSecureContext && typeof ClipboardItem !== 'undefined' && !!navigator.clipboard?.write)

// The clipboard's sequence number once Conductor last put a picture there, in the desktop app.
let imageSequence: number | null = null

/** Puts a PNG on this device's clipboard. Browsers only allow it while the page has focus. */
export async function writeClipboardImage(png: Blob): Promise<boolean> {
  try {
    if (isDesktopApp) {
      imageSequence = await invoke<number>('write_clipboard_image', new Uint8Array(await png.arrayBuffer()))
    } else {
      await navigator.clipboard.write([new ClipboardItem({ 'image/png': png })])
    }
    return true
  } catch {
    return false
  }
}

/** Nothing has been copied on this device since Conductor last put a picture there. Only known in the desktop app. */
export async function stillHoldsImage(): Promise<boolean> {
  if (!isDesktopApp || imageSequence == null) return false
  return invoke<number>('clipboard_sequence').then(
    (sequence) => sequence === imageSequence,
    () => false,
  )
}

/** Why shortcuts couldn’t be taken last time, for the connection details. */
let shortcutProblem: Problem | null = null
/** How many times the page asked for them, for the connection details. */
let shortcutAsks = 0

/**
 * In the desktop app, takes keys Windows would act on itself, like Alt+Tab and
 * the Windows key, while `surface` has focus, and gives them to `send` instead.
 * Browsers can only do this in full screen, with the keyboard lock.
 */
export function takeShortcuts(surface: HTMLElement, send: (code: string, down: boolean) => void): () => void {
  if (!isDesktopApp) return () => {}
  type Key = { code: string; down: boolean }
  const held = new Set<string>()
  let keys: Channel<Key> | null = null
  const start = () => {
    if (keys) return
    const channel = new Channel<Key>()
    channel.onmessage = ({ code, down }) => {
      if (keys !== channel) return
      if (down) held.add(code)
      else held.delete(code)
      send(code, down)
    }
    keys = channel
    shortcutProblem = null
    shortcutAsks++
    invoke('capture_keys', { keys: channel, request: channel.id }).catch((e) => {
      shortcutProblem = toProblem(e, 'Couldn’t send Windows shortcuts to the other PC.')
      if (keys === channel) keys = null
    })
  }
  const stop = () => {
    if (!keys) return
    const channel = keys
    keys = null
    // Only this request: a newer one may already have reached the app.
    invoke('release_keys', { request: channel.id }).catch(() => {})
    // Let go of them on the other PC too.
    for (const code of held) send(code, false)
    held.clear()
  }
  surface.addEventListener('focus', start)
  surface.addEventListener('blur', stop)
  if (document.activeElement === surface) start()
  return () => {
    surface.removeEventListener('focus', start)
    surface.removeEventListener('blur', stop)
    stop()
  }
}

/** Whether Windows shortcuts are being kept for the other PC, and how many keys were, for the connection details. */
export async function shortcutStatus(): Promise<{
  taking: boolean
  seen: number
  kept: number
  starts: number
  heard: number
  asks: number
  problem: Problem | null
} | null> {
  if (!isDesktopApp) return null
  type Status = { taking: boolean; seen: number; kept: number; starts: number; heard: number }
  const status = await invoke<Status>('shortcut_status').catch(() => null)
  return status && { ...status, asks: shortcutAsks, problem: shortcutProblem }
}

/** Whether saved files go straight into the Downloads folder, rather than being downloaded. */
export const savesToDownloads = isDesktopApp || (android?.savesToDownloads() ?? false)

/**
 * Somewhere to save a file from the other PC: straight into the Downloads
 * folder in the apps, or a download once it has all arrived in browsers.
 */
export async function saveFile(name: string): Promise<FileSink> {
  if (android) {
    const files = android
    const id = files.beginSave(name)
    if (id < 0) throw new Error('Android didn’t let Conductor create the file.')
    return {
      write: async (data) => {
        if (!files.writeSave(id, toBase64(data))) throw new Error('Android didn’t let Conductor write the file.')
      },
      finish: async () => {
        const saved = files.finishSave(id)
        if (!saved) throw new Error('Android didn’t let Conductor finish the file.')
        return saved
      },
      abort: async () => files.abortSave(id),
    }
  }
  if (isDesktopApp) {
    const id = await call<number>('begin_save', { name })
    return {
      write: (data) => call('write_save', data, { headers: { 'save-id': String(id) } }),
      finish: () => call('end_save', { id }),
      abort: () => call('abort_save', { id }),
    }
  }
  const parts: ArrayBuffer[] = []
  return {
    write: async (data) => void parts.push(data),
    finish: async () => {
      const url = URL.createObjectURL(new Blob(parts))
      const link = document.createElement('a')
      link.href = url
      link.download = name
      document.body.append(link)
      link.click()
      link.remove()
      // The download has its own copy long before then.
      setTimeout(() => URL.revokeObjectURL(url), 60_000)
      return name
    },
    abort: async () => void parts.splice(0),
  }
}
