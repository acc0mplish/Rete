import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createRolloutRetain } from './registry/rollout-retain.mjs'
import { createRolloutRetry } from './registry/rollout-retry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', label: 'Other', subject: 'o' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const makeDevices = letters => letters.split('').map(letter => ({
  id: `pc-${letter}`, name: letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))

function fixture(t, letters = 'ab') {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-rollout-retry-'))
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
  function startBatch(selected) {
    return registry.startWatchBatch(admin, {
      operationId: randomUUID(),
      targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    })
  }
  function claim(device, sequence = 1) {
    const request = { action: 'claim', id: device.id, generation: device.generation,
      sequence, requestId: randomUUID() }
    return { ...request, ...registry.reportLease(device.fingerprint, request) }
  }
  function restart(selected) {
    const index = registries.indexOf(registry)
    registry.close()
    registries.splice(index, 1)
    return open(selected)
  }
  const counts = () => Object.fromEntries(['report_watch_batch', 'report_watch_batch_target',
    'report_watch', 'report_lease'].map(table => [table,
    inspect.prepare(`SELECT count(*) AS n FROM ${table}`).get().n]))
  const retryRows = table => inspect.prepare(`SELECT count(*) AS n FROM ${table}`).get().n
  return { inspect, devices, registry, retain, retry, allow, time, setGroup, startBatch, claim, restart, counts, retryRows }
}

const bodyFor = (snapshot, reason, selected, operationId = randomUUID()) => ({
  operationId, snapshotHash: snapshot.snapshotHash, reason, targets: selected.map(({ id, generation }) => ({ id, generation })),
})

test('records explicit failure selection with preserved identifiers and request history', t => {
  const f = fixture(t, 'abc')
  const [a, b, c] = f.devices
  for (const device of f.devices) f.setGroup(device, 'g1')
  const batch = f.startBatch(f.devices)
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId: batch.operationId, siteId: 's1', group: 'g1' })
  f.time(1000)
  f.claim(a, 1)
  const { requestId, operationId, attempt } = f.claim(c)
  f.registry.reportLease(c.fingerprint, { action: 'start', id: c.id, generation: 1, sequence: 1, requestId, operationId, attempt })
  f.registry.report(c.fingerprint, { id: c.id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0' })
  f.time(900_000)
  const before = f.counts()
  const body = bodyFor(snapshot, 'attempt-expired', [a])
  const result = f.retry.retry(access, batch.operationId, body)
  assert.equal(result.operationId, body.operationId)
  assert.equal(result.parentOperationId, batch.operationId)
  assert.equal(result.snapshotHash, snapshot.snapshotHash)
  assert.equal(result.reason, 'attempt-expired')
  assert.equal(result.createdAt, iso(900_000))
  assert.equal(result.targetCount, 1)
  const target = snapshot.targets.find(item => item.id === a.id)
  assert.deepEqual(result.targets, [{
    id: a.id, generation: 1, binding: target.binding, watchId: target.watchId,
    outcome: 'failed', reason: 'attempt-expired',
  }])
  assert.deepEqual(f.counts(), before)
  assert.equal(f.retryRows('rollout_retry'), 1)
  assert.equal(f.retryRows('rollout_retry_target'), 1)
  assert.deepEqual(f.retry.read(access, body.operationId), result)
  assert.deepEqual(f.retry.history(access, batch.operationId),
    { operationId: batch.operationId, snapshotHash: snapshot.snapshotHash, retries: [result] })
  assert.deepEqual(f.retry.retry(access, batch.operationId, body), result)
  assert.equal(f.retryRows('rollout_retry'), 1)
  assert.throws(() => f.retry.retry(access, batch.operationId, { ...body, reason: 'watch-expired' }),
    { status: 409, code: 'stale-rollout-retry' })
  const second = f.retry.retry(access, batch.operationId, bodyFor(snapshot, 'watch-expired', [b]))
  assert.deepEqual([second.targets[0].outcome, second.targets[0].reason, second.targets[0].watchId],
    ['unreported', 'watch-expired', snapshot.targets.find(item => item.id === b.id).watchId])
  assert.equal(f.retry.history(access, batch.operationId).retries.length, 2)
  f.inspect.prepare('UPDATE report_lease SET request_id = ? WHERE request_id = ?').run(randomUUID(), requestId)
  const unavailable = { status: 503, code: 'unavailable' }
  assert.throws(() => f.retry.retry(access, batch.operationId, body), unavailable)
  assert.throws(() => f.retry.read(access, body.operationId), unavailable)
  assert.throws(() => f.retry.history(access, batch.operationId), unavailable)
})

test('rejects non-retryable, mismatched and malformed selections and rolls back ignored writes', t => {
  const f = fixture(t, 'ab')
  const [a, b] = f.devices
  for (const device of f.devices) f.setGroup(device, 'g1')
  const batch = f.startBatch(f.devices)
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId: batch.operationId, siteId: 's1', group: 'g1' })
  const stale = { status: 409, code: 'stale-rollout-retry' }
  const body = bodyFor(snapshot, 'watch-expired', [a])
  assert.throws(() => f.retry.retry(access, batch.operationId, body), stale)
  f.time(900_000)
  assert.throws(() => f.retry.retry(access, batch.operationId, { ...body, reason: 'attempt-expired' }), stale)
  assert.throws(() => f.retry.retry(access, batch.operationId,
    { ...body, targets: [{ id: a.id, generation: 2 }] }), stale)
  assert.throws(() => f.retry.retry(access, batch.operationId, { ...body, targets: [{ id: 'pc-z', generation: 1 }] }), stale)
  assert.throws(() => f.retry.retry(access, batch.operationId, bodyFor(snapshot, 'watch-expired', [b, a])), stale)
  assert.throws(() => f.retry.retry(access, batch.operationId, { ...body, snapshotHash: '0'.repeat(64) }), stale)
  assert.throws(() => f.retry.retry(access, batch.operationId, {
    ...body, targets: [{ id: a.id, generation: 1 }, { id: a.id, generation: 1 }],
  }), { status: 400, code: 'invalid-rollout-retry' })
  assert.throws(() => f.retry.retry(access, batch.operationId, { ...body, operationId: batch.operationId }),
    { status: 400, code: 'invalid-rollout-retry' })
  assert.throws(() => f.retry.retry({ ...access, admin: false }, batch.operationId, body),
    { status: 403, code: 'forbidden' })
  assert.throws(() => f.retry.retry(f.allow(admin, ['s2']), batch.operationId, body), { status: 404, code: 'not-found' })
  assert.equal(f.retryRows('rollout_retry'), 0)
  f.inspect.exec('CREATE TRIGGER ignore_retry_target BEFORE INSERT ON rollout_retry_target BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => f.retry.retry(access, batch.operationId, body), Error)
  assert.equal(f.retryRows('rollout_retry'), 0)
  f.inspect.exec('DROP TRIGGER ignore_retry_target')
  assert.equal(f.retry.retry(access, batch.operationId, body).targetCount, 1)
  const both = f.retry.retry(access, batch.operationId, bodyFor(snapshot, 'watch-expired', [a, b]))
  assert.deepEqual(both.targets.map(item => [item.id, item.watchId]),
    [a, b].map(device => [device.id, snapshot.targets.find(item => item.id === device.id).watchId]))
})

test('checks current scope and preserves cutoff membership across restart', t => {
  const f = fixture(t, 'ab')
  const [a, b] = f.devices
  for (const device of f.devices) f.setGroup(device, 'g1')
  const batch = f.startBatch(f.devices)
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId: batch.operationId, siteId: 's1', group: 'g1' })
  f.setGroup(b, 'g2')
  f.time(900_000)
  const body = bodyFor(snapshot, 'watch-expired', [b])
  const result = f.retry.retry(access, batch.operationId, body)
  assert.equal(result.targets[0].watchId, snapshot.targets.find(item => item.id === b.id).watchId)
  assert.throws(() => f.retry.retry(f.allow(other), batch.operationId, bodyFor(snapshot, 'watch-expired', [a])),
    { status: 404, code: 'not-found' })
  f.restart(f.devices)
  assert.deepEqual(f.retry.retry(access, batch.operationId, body), result)
  assert.equal(f.retry.history(access, batch.operationId).retries.length, 1)
})

test('rejects retry and replay when a snapshot installation generation is replaced', t => {
  const f = fixture(t, 'ab')
  const [a, b] = f.devices
  for (const device of f.devices) f.setGroup(device, 'g1')
  const batch = f.startBatch(f.devices)
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId: batch.operationId, siteId: 's1', group: 'g1' })
  f.time(900_000)
  const body = bodyFor(snapshot, 'watch-expired', [b])
  f.retry.retry(access, batch.operationId, body)
  f.restart([{ ...a, generation: 2, fingerprint: 'e'.repeat(64) }, b])
  assert.throws(() => f.retry.retry(access, batch.operationId, bodyFor(snapshot, 'watch-expired', [b])),
    { status: 404, code: 'not-found' })
  assert.throws(() => f.retry.retry(access, batch.operationId, body), { status: 404, code: 'not-found' })
  assert.equal(f.retryRows('rollout_retry'), 1)
})
