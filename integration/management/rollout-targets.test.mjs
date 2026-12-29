import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createRolloutRetain, loadSnapshot } from './registry/rollout-retain.mjs'
import { createRolloutResults } from './registry/rollout-results.mjs'
import { createRolloutRetry } from './registry/rollout-retry.mjs'
import { snapshotHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', label: 'Other', subject: 'o' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const makeDevices = letters => letters.split('').map(letter => ({
  id: `pc-${letter}`, name: letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))

function fixture(t, letters = 'abc') {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-rollout-targets-'))
  const path = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(path)
  let registries = []
  const devices = makeDevices(letters)
  function open(selected = devices) {
    const registry = createRegistry({
      db: path, devices: selected, members: [admin, other, viewer],
      organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    })
    registries.push(registry)
    return registry
  }
  const registry = open()
  t.after(() => {
    for (const item of registries.reverse()) item.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const retain = createRolloutRetain({ db: inspect, organizationId: 'org' })
  const results = createRolloutResults({ db: inspect, organizationId: 'org' })
  const retry = createRolloutRetry({ db: inspect, organizationId: 'org' })
  const allow = (member = admin, sites = ['s1', 's2']) => ({
    configured: member, admin: member.role === 'admin', allowed: new Set(sites),
    revision: registry.me(member).scopeRevision,
  })
  const time = offset => t.mock.timers.setTime(epoch + offset)
  function setGroup(device, group) {
    const editVersion = registry.detail(admin, device.id).device.editVersion
    registry.assign(admin, { targets: [{ id: device.id, editVersion }], changes: { group } })
  }
  function startBatch(selected, operationId = randomUUID()) {
    return registry.startWatchBatch(admin, {
      operationId,
      targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    })
  }
  function report(device, sequence) {
    registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0',
    })
  }
  function claim(device, sequence = 1) {
    const request = { action: 'claim', id: device.id, generation: device.generation,
      sequence, requestId: randomUUID() }
    return { ...request, ...registry.reportLease(device.fingerprint, request) }
  }
  function start(device, lease) {
    return registry.reportLease(device.fingerprint, {
      action: 'start', id: device.id, generation: device.generation, requestId: lease.requestId,
      sequence: lease.sequence, operationId: lease.operationId, attempt: lease.attempt,
    })
  }
  return { t, path, inspect, devices, registry, open, retain, results, retry, allow, time, setGroup,
    startBatch, report, claim, start }
}

test('only the batch owner can capture first, even with explicit matching targets', t => {
  const f = fixture(t, 'a')
  const { operationId } = f.startBatch(f.devices)
  const body = { operationId, siteId: 's1', group: null }
  const access = f.allow(other)
  const targets = f.devices.map(({ id, generation }) => ({ id, generation }))
  for (const request of [body, { ...body, targets }]) {
    assert.throws(() => f.retain.capture(access, request), { status: 404, code: 'not-found' })
    assert.equal(loadSnapshot(f.inspect, operationId), null)
  }
  assert.equal(f.retain.capture(f.allow(), body).operationId, operationId)
})

test('retains cutoff membership, generation, watch snapshot and scoped durable reads', t => {
  const f = fixture(t)
  const [a, b] = f.devices
  f.setGroup(a, 'g1')
  f.setGroup(b, 'g1')
  const batch = f.startBatch([a, b])
  const access = f.allow()
  const body = { operationId: batch.operationId, siteId: 's1', group: 'g1' }
  const snap = f.retain.capture(access, body)
  assert.equal(snap.cutoffAt, iso(0))
  assert.equal(snap.snapshotHash, snapshotHash([a, b]))
  assert.deepEqual(snap.targets.map(item => [item.id, item.generation, item.watchId]),
    batch.items.map(item => [item.id, item.generation, item.watchId]))
  assert.ok(snap.targets.every(item => item.binding && item.exclusion === null))
  f.setGroup(b, 'g2')
  assert.deepEqual(f.retain.read(access, snap.operationId), snap)
  assert.deepEqual(f.retain.capture(access, body), snap)
  assert.throws(() => f.retain.capture(access, { ...body, group: 'g2' }),
    { status: 409, code: 'stale-rollout' })
  assert.throws(() => f.retain.read({ ...access, admin: false }, snap.operationId),
    { status: 403, code: 'forbidden' })
  assert.throws(() => f.retain.read({ ...access, allowed: new Set(['s2']) }, snap.operationId),
    { status: 404, code: 'not-found' })
  const persisted = new DatabaseSync(f.path)
  t.after(() => persisted.close())
  assert.deepEqual(loadSnapshot(persisted, snap.operationId).snapshot.operation_id, snap.operationId)
  f.inspect.prepare('UPDATE rollout_snapshot SET snapshot_hash = ? WHERE operation_id = ?')
    .run('0'.repeat(64), snap.operationId)
  assert.throws(() => f.retain.read(access, snap.operationId), { status: 503, code: 'unavailable' })
})

test('explicit snapshots validate current membership and roll back ignored writes', t => {
  const f = fixture(t)
  const [a, b] = f.devices
  f.setGroup(a, 'g1')
  const access = f.allow()
  const operationId = randomUUID()
  const snap = f.retain.capture(access, {
    operationId, siteId: 's1', group: 'g1', cutoffAt: iso(0), targets: [{ id: a.id, generation: 1 }],
  })
  assert.equal(snap.cutoffAt, iso(0))
  assert.equal(snap.targets[0].watchId, null)
  const other = randomUUID()
  assert.throws(() => f.retain.capture(access, {
    operationId: other, siteId: 's1', group: 'g1',
    targets: [{ id: a.id, generation: 1 }, { id: b.id, generation: 1 }],
  }), { status: 409, code: 'stale-rollout' })
  const count = id => f.inspect.prepare('SELECT count(*) AS n FROM rollout_snapshot WHERE operation_id = ?').get(id).n
  assert.equal(count(other), 0)
  assert.throws(() => f.retain.capture(access, {
    operationId: other, siteId: 's1', group: 'g1', targets: [{ id: a.id, generation: 2 }],
  }), { status: 409, code: 'stale-rollout' })
  assert.equal(count(other), 0)
  assert.throws(() => f.retain.capture(access, {
    operationId: other, siteId: 's1', group: 'g1', targets: [],
  }), { status: 400, code: 'invalid-rollout' })
  for (const generation of [undefined, null, '1', 0, -1, 1.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.throws(() => f.retain.capture(access, {
      operationId: other, siteId: 's1', group: 'g1', targets: [{ id: a.id, generation }],
    }), { status: 400, code: 'invalid-rollout' })
  }
  assert.throws(() => f.retain.capture(access, {
    operationId: other, siteId: 's1', group: 'g1', targets: Array(1),
  }), { status: 400, code: 'invalid-rollout' })
  assert.equal(count(other), 0)
  f.inspect.exec('CREATE TRIGGER ignore_target BEFORE INSERT ON rollout_target BEGIN SELECT RAISE(IGNORE); END')
  const atomic = randomUUID()
  assert.throws(() => f.retain.capture(access, {
    operationId: atomic, siteId: 's1', group: 'g1', targets: [{ id: a.id, generation: 1 }],
  }), Error)
  assert.equal(count(atomic), 0)
  f.inspect.exec('DROP TRIGGER ignore_target')
  assert.equal(f.retain.capture(access, {
    operationId: atomic, siteId: 's1', group: 'g1', targets: [{ id: a.id, generation: 1 }],
  }).operationId, atomic)
})

test('explicit capture rejects a generation replaced after target selection', t => {
  const f = fixture(t, 'a')
  const [a] = f.devices
  const selected = { id: a.id, generation: a.generation }
  const access = f.allow()
  const operationId = randomUUID()
  const body = { operationId, siteId: 's1', group: null, targets: [selected] }
  const replacement = { ...a, generation: 2, fingerprint: 'e'.repeat(64) }
  f.open([replacement])
  assert.throws(() => f.retain.capture(access, body), { status: 409, code: 'stale-rollout' })
  assert.equal(loadSnapshot(f.inspect, operationId), null)
  const snapshot = f.retain.capture(access, {
    ...body, targets: [{ id: a.id, generation: replacement.generation }],
  })
  assert.equal(snapshot.targets[0].generation, replacement.generation)
})
test('standalone snapshot and retry IDs cannot overlap in either order', t => {
  const f = fixture(t, 'a'), access = f.allow(), targets = [{ id: 'pc-a', generation: 1 }]
  const capture = operationId => f.retain.capture(access, { operationId, siteId: 's1', group: null, targets })
  const standalone = capture(randomUUID()), parent = capture(f.startBatch(f.devices).operationId), id = randomUUID()
  const submit = operationId => f.retry.retry(access, parent.operationId,
    { operationId, snapshotHash: parent.snapshotHash, reason: 'watch-expired', targets })
  f.time(900_000)
  assert.throws(() => submit(standalone.operationId), { status: 409 })
  assert.deepEqual(capture(standalone.operationId), standalone)
  assert.equal(submit(id).operationId, id)
  assert.throws(() => capture(id), { status: 409 })
})
