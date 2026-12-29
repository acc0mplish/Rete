import assert from 'node:assert/strict'
import { mkdtemp, rm, statfs } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createInstallPreflightRunner } from './install-preflight.mjs'

const scopeRevision = 'scope-1'
const targets = ['pc1', 'pc2'].map(id => ({ id, os: 'linux', generation: 1, requiredMiB: 1 }))
const enough = { bavail: 256n, bsize: 4096n }
const insufficient = { ...enough, bavail: 255n }

function report(target, space = 'enough', optionalDriver, receivedAt = new Date().toISOString()) {
  const { requiredMiB, ...identity } = target
  return {
    ...identity,
    status: space,
    preflight: {
      requiredMiB, space, arch: 'x64', session: 'x11', capture: 'available',
      input: 'available', receivedAt,
    },
    connectionStatus: 'connected',
    optionalDriver,
    modules: { terminal: 'available', 'display.virtual': 'available' },
  }
}

test('platform checks isolate blocked devices even with enough space and a present driver', async () => {
  const win = { install: 'system', service: 'running', tray: 'running', session: 'active' }
  const linux = { session: 'x11', capture: 'available', input: 'available' }
  for (const [os, fields] of [
    ['windows', { ...win, service: 'stopped' }], ['windows', { ...win, service: 'missing' }],
    ['windows', { ...win, tray: 'stopped' }], ['windows', { ...win, session: 'signed-out' }],
    ['windows', { ...win, tray: 'unknown' }], ['linux', { session: 'headless', capture: 'blocked', input: 'unknown' }],
    ['linux', { ...linux, capture: 'blocked' }], ['linux', { ...linux, input: 'unknown' }],
    ['linux', { ...linux, session: 'wayland', input: 'approval-required' }],
    ['macos', { screen: 'denied', input: 'granted' }], ['macos', { screen: 'granted', input: 'unknown' }],
    ['macos', { screen: 'restart-required', input: 'granted' }],
  ]) {
    const selection = [{ ...targets[0], os }, targets[1]]
    const row = report(selection[0], 'enough', 'present')
    const at = Date.now() - 2000
    row.preflight = { ...fields, requiredMiB: 1, space: 'enough', arch: 'x64', receivedAt: new Date(at).toISOString() }
    const items = [row, report(targets[1], 'enough', 'missing')]
    const run = createInstallPreflightRunner({ targets: selection, scopeRevision, readScopedSnapshot: () => ({ scopeRevision, items }) })
    const result = await run()
    assert.deepEqual([result.eligibleIds, result.items[0].reasons], [['pc2'], ['verify-platform']])
    assert.equal(result.items[0].connectionStatus, 'connected')
    row.status = 'insufficient'
    Object.assign(row.preflight, { space: row.status, receivedAt: new Date(at + 1000).toISOString() })
    assert.deepEqual((await run()).items[0].reasons, ['free-install-space', 'verify-platform'])
    const healthy = { windows: win, linux, macos: { screen: 'granted', input: 'granted' } }
    row.status = 'enough'
    Object.assign(row.preflight, healthy[os], { space: 'enough', receivedAt: new Date().toISOString() })
    assert.deepEqual((await run()).eligibleIds, ['pc1', 'pc2'])
  }
})

test('a later run cannot recover from an older or malformed receipt', async () => {
  const items = [report(targets[0], 'insufficient'), report(targets[1])]
  const run = createInstallPreflightRunner({ targets, scopeRevision, readScopedSnapshot: () => ({ scopeRevision, items }) })
  assert.deepEqual((await run()).eligibleIds, ['pc2'])
  const older = new Date(Date.now() - 60000).toISOString()
  items[0] = report(targets[0])
  for (const time of [items[0].preflight.receivedAt.replace('Z', '+00:00'), null, older, older]) {
    items[0].preflight.receivedAt = time
    const result = await run()
    assert.deepEqual(result.eligibleIds, ['pc2'])
    assert.equal(result.items[0].evidence, null)
  }
})

async function tempDirectory(t) {
  const directory = await mkdtemp(join(tmpdir(), 'install-preflight-'))
  t.after(() => rm(directory, { recursive: true, force: true }))
  return directory
}

test('uses the real filesystem probe on a temporary directory', async t => {
  const directory = await tempDirectory(t)
  const target = targets[0]
  const { bavail, bsize } = await statfs(directory, { bigint: true })
  const measured = bavail * bsize >= 1048576n ? 'enough' : 'insufficient'
  const row = report(target, measured === 'enough' ? 'insufficient' : 'enough')
  const run = createInstallPreflightRunner({
    targets: [target], scopeRevision,
    readScopedSnapshot: () => ({ scopeRevision, items: [row] }),
    localProbe: { id: target.id, directory },
  })
  const result = await run()
  assert.equal(result.status, 'checked')
  assert.equal(result.items[0].space, measured)
  assert.equal(result.items[0].optionalDriver, 'unknown')
  assert.equal(result.items[0].modules['display.virtual'], 'unknown')
})

test('isolates low space and missing drivers, and rechecks the original selection', async t => {
  const directory = await tempDirectory(t)
  let freeSpace = insufficient
  const now = Date.now()
  const items = [report(targets[0], 'enough', 'present'), report(targets[1], 'enough', 'missing', new Date(now - 3000).toISOString())]
  const run = createInstallPreflightRunner({
    targets, scopeRevision, readScopedSnapshot: () => ({ scopeRevision, items }),
    localProbe: { id: 'pc1', directory },
    readSpace: async () => freeSpace,
  })
  const first = await run()
  assert.deepEqual(first.eligibleIds, ['pc2'])
  assert.deepEqual(first.items[0].reasons, ['free-install-space'])
  assert.equal(first.items[0].modules['display.virtual'], 'available')
  assert.equal(first.items[1].modules['display.virtual'], 'permission-required')
  assert.equal(first.items[1].modules.terminal, 'available')
  assert.equal(first.items[1].connectionStatus, 'connected')
  items[1] = report(targets[1], 'insufficient', 'missing', new Date(now - 2000).toISOString())
  assert.deepEqual((await run()).eligibleIds, [])

  freeSpace = enough
  items[1] = report(targets[1], 'enough', 'present', new Date(now - 1000).toISOString())
  const repaired = await run()
  assert.deepEqual(repaired.eligibleIds, ['pc1', 'pc2'])
  assert.equal(repaired.items[1].modules['display.virtual'], 'available')

  freeSpace = null
  const unreadable = await run()
  assert.deepEqual(unreadable.eligibleIds, ['pc2'])
  assert.equal(unreadable.items[0].space, 'unknown')
  assert.deepEqual(unreadable.items[0].reasons, ['measure-install-space'])
})

test('unknown, stale and invalid evidence cannot qualify a device', async () => {
  const items = [report(targets[0], 'unknown'), report(targets[1])]
  const run = createInstallPreflightRunner({
    targets, scopeRevision, readScopedSnapshot: () => ({ scopeRevision, items }),
  })
  items[1].preflight.receivedAt = '2000-01-01T00:00:00.000Z'
  let result = await run()
  assert.deepEqual(result.eligibleIds, [])
  assert.deepEqual(result.items.map(item => item.status), ['unknown', 'unknown'])
  assert.equal(result.items[1].evidence, null)

  const now = Date.now()
  items[1] = report(targets[1], 'enough', undefined, new Date(now - 2000).toISOString())
  items[1].preflight.requiredMiB = 2
  result = await run()
  assert.deepEqual(result.eligibleIds, [])
  assert.equal(result.items[1].evidence, null)
  items[1] = report(targets[1], 'enough', undefined, new Date(now - 1000).toISOString())
  items[1].preflight.arch = 'other'
  assert.deepEqual((await run()).items[1].reasons, ['verify-platform'])
})

test('discards results for missing targets, changed generation or changed scope', async () => {
  let revision = scopeRevision
  const items = [report(targets[0]), report(targets[1])]
  const run = createInstallPreflightRunner({
    targets, scopeRevision, readScopedSnapshot: () => ({ scopeRevision: revision, items }),
  })
  const discarded = { status: 'stale', items: [], eligibleIds: [] }
  items.pop()
  assert.deepEqual(await run(), discarded)
  items.push({ ...report(targets[1]), generation: 2 })
  assert.deepEqual(await run(), discarded)
  items[1] = report(targets[1])
  revision = 'scope-2'
  assert.deepEqual(await run(), discarded)
})

test('discards a late measurement on cancellation or after a newer run', async t => {
  const directory = await tempDirectory(t)
  const target = targets[0]
  const row = report(target)
  let enterProbe
  let releaseProbe
  const run = createInstallPreflightRunner({
    targets: [target], scopeRevision,
    readScopedSnapshot: () => ({ scopeRevision, items: [row] }),
    localProbe: { id: target.id, directory },
    readSpace: () => new Promise(resolve => {
      releaseProbe = resolve
      enterProbe()
    }),
  })
  for (const mode of ['cancelled', 'stale']) {
    const controller = new AbortController()
    const entered = new Promise(resolve => { enterProbe = resolve })
    const pending = run({ signal: controller.signal })
    await Promise.race([entered, pending])
    assert.equal(typeof releaseProbe, 'function')
    if (mode === 'cancelled') {
      controller.abort()
    } else {
      row.status = 'missing'
      row.preflight = null
      assert.deepEqual((await run()).eligibleIds, [])
    }
    releaseProbe(enough)
    releaseProbe = undefined
    assert.deepEqual(await pending, { status: mode, items: [], eligibleIds: [] })
  }
})
