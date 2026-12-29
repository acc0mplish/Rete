import assert from 'node:assert/strict'
import test from 'node:test'
import { resolve } from 'node:path'
import { checkBefore, createAfterCheck } from './install-phases.mjs'

const directory = resolve('trusted-fixture')
const input = { directory, os: 'linux', arch: 'x64', requiredMiB: 2 }
const identity = { path: directory, dev: 1n, ino: 2n }
const receipt = (time, offset) => new Date(time + offset).toISOString()
const target = { id: 'fixture-a', generation: 1, os: 'windows', requiredMiB: 2 }

test('before measures the selected directory, rejects unknown space, and confirms identity', async () => {
  const dependencies = {
    platform: 'linux', arch: 'x64',
    identify: async path => { assert.equal(path, directory); return identity },
    verifyAccess: async (path, platform) => {
      assert.equal(path, directory)
      assert.equal(platform, 'linux')
    },
    readSpace: async (path, options) => {
      assert.equal(path, directory)
      assert.deepEqual(options, { bigint: true })
      return { bavail: 512n, bsize: 4096n }
    },
  }
  assert.equal((await checkBefore(input, dependencies)).status, 'ready')
  const cases = [
    [{ platform: 'darwin' }, 'verify-platform'],
    [{ arch: 'arm64' }, 'verify-platform'],
    [{ verifyAccess: async () => { throw Error(directory) } }, 'verify-access'],
    [{ readSpace: async () => ({ bavail: 511n, bsize: 4096n }) }, 'free-install-space'],
    [{ readSpace: async () => ({ bavail: '512', bsize: 4096n }) }, 'measure-install-space'],
    [{ readSpace: async () => { throw Error(directory) } }, 'measure-install-space'],
    [{ identify: async () => null }, 'verify-directory'],
    [{ verifyAccess: async () => { identity.ino = 3n },
      identify: async () => ({ ...identity }) }, 'target-changed'],
  ]
  for (const [overrides, reason] of cases) {
    const result = await checkBefore(input, { ...dependencies, ...overrides })
    assert.equal(result.status, 'blocked')
    assert.equal(result.reasons[0].code, reason)
    assert.equal(JSON.stringify(result).includes(directory), false)
  }
})

test('after retains the original selection through recovery and regression', async () => {
  const time = Date.now()
  const targets = [target, { ...target, id: 'fixture-b' }]
  const report = (device, service, offset, optionalDriver) => ({
    id: device.id, generation: device.generation, os: device.os, status: 'enough',
    preflight: {
      requiredMiB: 2, arch: 'x64', space: 'enough', install: 'system',
      service, tray: 'running', session: 'active', receivedAt: receipt(time, offset),
    },
    ...(optionalDriver === undefined ? {} : { optionalDriver }),
  })
  const scopeRevision = 'fixture-scope'
  const items = [report(targets[0], 'stopped', -6000), report(targets[1], 'missing', -6000)]
  const snapshot = { scopeRevision, items }
  const run = createAfterCheck({ targets, scopeRevision, readScopedSnapshot: () => snapshot })
  const first = await run()
  assert.deepEqual(first.items.map(item => item.basicConnection), ['unknown', 'unknown'])
  assert.equal(first.items[0].reasons[0].code, 'verify-service')
  items[0] = report(targets[0], 'running', -5000, 'missing')
  items[1] = report(targets[1], 'running', -5000)
  const recovered = await run()
  assert.deepEqual(recovered.items.map(item => [item.basicConnection, item.optionalDriver]),
    [['ready', 'missing'], ['ready', 'unknown']])
  items[0] = report(targets[0], 'stopped', -4000, 'present')
  items[1].preflight.service = 'running-on-machine-secret'
  const mixed = await run()
  assert.deepEqual(mixed.items.map(item => item.status), ['unknown', 'unknown'])
  assert.equal(mixed.items[1].reasons.at(-1).code, 'refresh-preflight-report')
  assert.doesNotMatch(JSON.stringify(mixed), /machine-secret|fixture-a|fixture-b/)
  items[0] = report(targets[0], 'running', -5000)
  assert.equal((await run()).items[0].basicConnection, 'unknown')
  const controller = new AbortController()
  controller.abort()
  assert.equal((await run({ signal: controller.signal })).status, 'cancelled')
  items[1].generation += 1
  assert.equal((await run()).status, 'stale')
  items[1].generation -= 1
  assert.equal((await run()).status, 'stale')
})
