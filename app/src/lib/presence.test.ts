import assert from 'node:assert/strict'
import { test } from 'node:test'
import { judge } from './presence.ts'
import type { Device, HostInfo } from './types.ts'

const host: HostInfo = { name: 'PC', version: '0.1.24', protocol: 1, os: 'windows', displays: [] }
const pc = (more: Partial<Device> = {}): Device => ({
  id: '1',
  name: 'PC',
  dnsName: '',
  address: '100.64.0.1',
  os: 'windows',
  online: false,
  host: null,
  isSelf: false,
  isYou: false,
  ...more,
})

test('a PC that answers is online, whatever the list says', () => {
  const { device, misses } = judge({ device: pc({ silent: true }), listed: true, answer: host, misses: 5 })
  assert.equal(device.host, host)
  assert.equal(device.online, true)
  assert.equal(device.silent, false)
  assert.equal(misses, 0)
})

test('one lost answer doesn’t make a PC offline, two do', () => {
  const before = pc({ host, online: true })
  const first = judge({ device: pc(), listed: false, answer: null, before, misses: 0 })
  assert.equal(first.device.host, host)
  assert.equal(first.misses, 1)
  const second = judge({ device: pc(), listed: false, answer: null, before: first.device, misses: first.misses })
  assert.equal(second.device.host, null)
  assert.equal(second.device.silent, true)
})

test('just opened, one lost answer leaves a PC unknown', () => {
  const first = judge({ device: pc(), listed: false, answer: null, before: pc({ checking: true }), misses: 0 })
  assert.equal(first.device.checking, true)
  const second = judge({ device: pc(), listed: false, answer: null, before: first.device, misses: first.misses })
  assert.equal(second.device.checking, false)
  assert.equal(second.device.silent, true)
})

test('a PC another PC reached just now is online', () => {
  const { device } = judge({ device: pc({ host, online: true }), listed: true, answer: null, misses: 3 })
  assert.equal(device.host, host)
})

test('the list tells a PC without Conductor from one that’s asleep', () => {
  const running = judge({ device: pc({ online: true }), listed: true, answer: null, misses: 0 })
  assert.equal(running.device.online && !running.device.silent, true)
  const asleep = judge({ device: pc({ online: true, silent: true }), listed: true, answer: null, misses: 0 })
  assert.equal(asleep.device.silent, true)
})
