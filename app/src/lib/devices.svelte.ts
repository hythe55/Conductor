import { deviceUrl, probe } from './api'
import { type Problem, toProblem } from './errors'
import { tailscaleOff } from './phone'
import { devicesFrom, devicesFromNearby, listDevices, rememberDevices, rememberedDevices } from './platform'
import { judge } from './presence'
import type { Device, HostInfo, NearbyPc } from './types'

/**
 * The owner's PCs. Another PC says which there are, and this device asks each
 * of them itself whether it's there, since that's what matters for connecting.
 * PCs show as soon as they answer, rather than when the slowest has.
 */
export class Devices {
  /** Every device, including the one this runs on. Null until any are known. */
  all = $state.raw<Device[] | null>(null)
  /** Why there's nothing to show. */
  error = $state.raw<Problem | null>(null)
  /** Tailscale is off on this phone. */
  off = $state(false)
  /** A PC missed one answer, so it's worth looking again soon. */
  unsure = false

  #misses = new Map<string, number>()
  /** When each PC last answered this device itself. */
  #heard = new Map<string, number>()
  #looking: Promise<void> | null = null

  constructor() {
    // Shown while the first look around is under way.
    const known = rememberedDevices()
    if (known.length) this.all = known.map((d) => ({ ...d, checking: true }))
  }

  /** The PC itself has answered this device since `at`. */
  heardSince(id: string, at: number) {
    return (this.#heard.get(id) ?? 0) > at
  }

  /** Asks one PC whether it's there. */
  async check(d: Device): Promise<boolean> {
    const host = await probe(deviceUrl(d))
    if (host) this.#answered(d.id, host)
    return !!host
  }

  /** Looks for every PC once. Joins a look that's already under way. */
  refresh(): Promise<void> {
    this.#looking ??= this.#look(listDevices()).finally(() => (this.#looking = null))
    return this.#looking
  }

  /** Lists the devices `pc` knows. Throws when it can't be reached. */
  async useList(list: Promise<Device[]>) {
    await list
    await this.#looking
    await this.#look(list)
  }

  usePc(name: string) {
    return this.useList(devicesFrom(name))
  }

  useNearby(found: NearbyPc[]) {
    return this.useList(devicesFromNearby(found))
  }

  async #look(listing: Promise<Device[]>) {
    const off = tailscaleOff()
    const answers = new Map<string, Promise<HostInfo | null>>()
    const ask = (d: Device) => {
      // The page's own PC answers through the list.
      if (d.isYou || !d.address || answers.has(d.id)) return
      answers.set(
        d.id,
        probe(deviceUrl(d)).then((host) => {
          if (host) this.#answered(d.id, host)
          return host
        }),
      )
    }
    const known = this.all ?? []
    known.forEach(ask)

    let list: Device[] | null = null
    let problem: unknown = null
    try {
      list = await listing
    } catch (e) {
      problem = e
    }
    list?.forEach(ask)
    if (list && !this.all) this.all = list.map((d) => ({ ...d, checking: !d.host && !d.isYou && !!d.address }))

    const found = new Map(await Promise.all([...answers].map(async ([id, a]) => [id, await a] as const)))
    this.off = off && !list && ![...found.values()].some(Boolean)
    if (!list && !known.length) {
      this.error = toProblem(problem, 'Couldn’t get the list of devices.')
      return
    }
    this.error = null
    this.unsure = false
    const shown = (list ?? known).map((device) => {
      if (device.isYou) return device
      const before = this.all?.find((d) => d.id === device.id)
      const now = judge({
        device,
        listed: !!list,
        answer: found.get(device.id) ?? null,
        before,
        misses: this.#misses.get(device.id) ?? 0,
      })
      this.#misses.set(device.id, now.misses)
      if (now.misses === 1) this.unsure = true
      return now.device
    })
    this.all = sorted(shown)
    if (list || shown.some((d) => d.host)) rememberDevices(this.all)
  }

  #answered(id: string, host: HostInfo) {
    this.#heard.set(id, Date.now())
    this.#misses.set(id, 0)
    const at = this.all?.findIndex((d) => d.id === id) ?? -1
    if (at < 0) return
    // In place: the list is only put in order once every PC has had its turn.
    const d = this.all![at]
    this.all = this.all!.with(at, {
      ...d,
      host,
      online: true,
      silent: false,
      checking: false,
      lastSeen: undefined,
      wake: host.wake ?? d.wake,
    })
  }
}

/** PCs that can be controlled first, then by name. */
function sorted(list: Device[]) {
  const rank = (d: Device) => (d.host ? 0 : 1)
  return [...list].sort((a, b) => rank(a) - rank(b) || a.name.localeCompare(b.name))
}
