import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createRolloutRetain } from './registry/rollout-retain.mjs'
import { aggregateOutcomes, createRolloutResults } from './registry/rollout-results.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const makeDevices = letters => letters.split('').map(letter => ({
  id: `pc-${letter}`, name: letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))

function fixture(t, letters = 'abc') {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-rollout-results-'))
  const path = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(path)
  let registries = []
  const devices = makeDevices(letters)
  function open(selected = devices) {
    const registry = createRegistry({
      db: path, devices: selected, members: [admin, viewer],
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
  const allow = (member = admin, sites = ['s1', 's2']) => ({
    configured: member, admin: member.role === 'admin', allowed: new Set(sites),
    revision: registry.me(member).scopeRevision,
  })
  const time = offset => t.mock.timers.setTime(epoch + offset)
  function startBatch(selected) {
    return registry.startWatchBatch(admin, {
      operationId: randomUUID(),
      targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    })
  }
  function report(device, sequence, connection = registry) {
    connection.report(device.fingerprint, {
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
  function restart(selected) {
    const index = registries.indexOf(registry)
    registry.close()
    registries.splice(index, 1)
    return open(selected)
  }
  return { inspect, devices, registry, retain, results, allow, time, startBatch, report, claim, start, restart }
}

test('separates waiting, in-progress, checking and matched-attempt success, preserving success', t => {
  const f = fixture(t, 'abcd')
  const [a, b, c, d] = f.devices
  const batch = f.startBatch([a, b, c, d])
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId: batch.operationId, siteId: 's1', group: null })
  f.time(1000)
  const leaseA = f.claim(a, 1)
  assert.equal(leaseA.state, 'leased')
  assert.equal(f.start(a, leaseA).state, 'started')
  const leaseB = f.claim(b, 1)
  assert.equal(f.start(b, leaseB).state, 'started')
  f.time(1500)
  f.report(a, 1)
  f.report(d, 1)
  const early = f.results.collect(access, batch.operationId, iso(2000))
  assert.deepEqual(early.items.map(item => [item.id, item.outcome, item.attempt]),
    [[a.id, 'success', 1], [b.id, 'in-progress', 1], [c.id, 'waiting', null], [d.id, 'success', 0]])
  assert.equal(early.items[0].sequence, 1)
  assert.equal(early.items[0].receivedAt, iso(1500))
  assert.deepEqual(early.counts, { waiting: 1, 'in-progress': 1, failed: 0, unreported: 0,
    checking: 0, success: 2, total: 4 })
  assert.equal(early.unbacked, 0)
  f.time(62000)
  f.registry.watchBatch(admin, batch.operationId, true)
  const middle = f.results.collect(access, batch.operationId, iso(62000))
  assert.equal(middle.items.find(item => item.id === b.id).outcome, 'checking')
  assert.equal(middle.items.find(item => item.id === b.id).reason, 'attempt-checking')
  assert.deepEqual(middle.items.find(item => item.id === a.id), early.items[0])
  const replaced = f.restart([
    { ...a, generation: 2, fingerprint: 'e'.repeat(64) }, b, c, d,
  ])
  f.time(63000)
  f.report({ ...a, generation: 2, fingerprint: 'e'.repeat(64) }, 1, replaced)
  const late = f.results.collect(access, batch.operationId, iso(63000))
  assert.deepEqual(late.items.find(item => item.id === a.id), early.items[0])
  assert.equal(late.items.find(item => item.id === d.id).outcome, 'success')
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_receipt').get().n, 2)
  assert.equal(f.inspect.prepare('SELECT generation FROM rollout_receipt WHERE id = ?').get(a.id).generation, 1)
  assert.equal(snapshot.targetCount, 4)
})

test('a deleted attempt with audit evidence cannot become a direct report before first collect', t => {
  const f = fixture(t, 'a')
  const [device] = f.devices
  const { operationId } = f.startBatch([device])
  const access = f.allow()
  f.retain.capture(access, { operationId, siteId: 's1', group: null })
  f.time(1000)
  const lease = f.claim(device)
  assert.equal(f.start(device, lease).state, 'started')
  f.time(1500)
  f.report(device, 1)
  assert.equal(f.inspect.prepare('DELETE FROM report_lease WHERE request_id = ?').run(lease.requestId).changes, 1)
  assert.ok(f.inspect.prepare('SELECT 1 FROM report_lease_audit WHERE operation_id = ?').get(lease.operationId))
  const page = f.results.collect(access, operationId, iso(2000))
  assert.deepEqual([page.items[0].outcome, page.unbacked, page.counts.success], ['checking', 1, 0])
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_receipt').get().n, 0)
})

test('classifies failed, unreported and checking outcomes and rejects mismatched evidence', t => {
  const f = fixture(t, 'abc')
  const [a, b, c] = f.devices
  const batch = f.startBatch([a, b, c])
  const access = f.allow()
  f.retain.capture(access, { operationId: batch.operationId, siteId: 's1', group: null })
  f.time(1000)
  f.claim(a, 1)
  const leaseC = f.claim(c, 1)
  assert.equal(f.start(c, leaseC).state, 'started')
  const page = f.results.collect(access, batch.operationId, iso(900_000))
  assert.deepEqual(page.items.map(item => [item.id, item.outcome, item.reason, item.evidenceBacked]), [
    [a.id, 'failed', 'attempt-expired', true],
    [b.id, 'unreported', 'watch-expired', true],
    [c.id, 'checking', 'attempt-checking', true],
  ])
  assert.deepEqual(page.counts, { waiting: 0, 'in-progress': 0, failed: 1, unreported: 1,
    checking: 1, success: 0, total: 3 })
  f.inspect.prepare('UPDATE report_lease SET generation = 2 WHERE operation_id = ?').run(leaseC.operationId)
  const mismatch = f.results.collect(access, batch.operationId, iso(900_000))
  const itemC = mismatch.items.find(item => item.id === c.id)
  assert.deepEqual([itemC.outcome, itemC.reason, itemC.evidenceBacked],
    ['checking', 'evidence-mismatch', false])
  assert.equal(mismatch.counts.total, 2)
  assert.equal(mismatch.unbacked, 1)
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_receipt').get().n, 0)
})

test('aggregates backed outcomes, rolls back failed writes and rejects a replaced request ID', t => {
  assert.deepEqual(aggregateOutcomes([
    { outcome: 'success', evidenceBacked: true },
    { outcome: 'success', evidenceBacked: false },
    { outcome: 'failed', evidenceBacked: true },
    { outcome: 'unknown', evidenceBacked: true },
  ]), { waiting: 0, 'in-progress': 0, failed: 1, unreported: 0, checking: 0, success: 1, total: 2 })
  const f = fixture(t, 'a')
  const [a] = f.devices
  const { operationId } = f.startBatch([a])
  const access = f.allow()
  f.retain.capture(access, { operationId, siteId: 's1', group: null })
  f.time(1000)
  const lease = f.claim(a, 1)
  assert.equal(f.start(a, lease).state, 'started')
  f.time(1500)
  f.report(a, 1)
  f.inspect.exec('CREATE TRIGGER ignore_result BEFORE INSERT ON rollout_result BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => f.results.collect(access, operationId, iso(2000)), Error)
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_receipt').get().n, 0)
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_result').get().n, 0)
  f.inspect.exec('DROP TRIGGER ignore_result')
  const page = f.results.collect(access, operationId, iso(2000))
  assert.deepEqual([page.items[0].outcome, page.items[0].attempt, page.items[0].sequence,
    page.items[0].receivedAt], ['success', 1, 1, iso(1500)])
  assert.deepEqual(f.inspect.prepare('SELECT request_id FROM rollout_receipt').all().map(r => r.request_id), [lease.requestId])
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_result').get().n, 1)
  f.inspect.prepare('UPDATE report_lease SET request_id = ?').run(randomUUID())
  const unavailable = { status: 503, code: 'unavailable' }
  assert.throws(() => f.results.read(access, operationId, iso(2000)), unavailable)
  assert.throws(() => f.results.collect(access, operationId, iso(2000)), unavailable)
  assert.throws(() => createRolloutResults({ db: f.inspect, organizationId: 'org' }), unavailable)
})
