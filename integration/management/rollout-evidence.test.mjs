import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createRolloutRetain } from './registry/rollout-retain.mjs'
import { createRolloutRetry } from './registry/rollout-retry.mjs'
import { createRolloutResults } from './registry/rollout-results.mjs'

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

function received(t) {
  const f = fixture(t, 'ab')
  const [device, other] = f.devices
  const { operationId } = f.startBatch(f.devices)
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId, siteId: 's1', group: null })
  f.time(1000)
  const lease = f.claim(device)
  assert.equal(f.start(device, lease).state, 'started')
  f.time(1500)
  f.report(device, 1)
  return { ...f, access, operationId, snapshot, other }
}

test('missing final attempt audit cannot publish a first receipt', t => {
  const f = received(t)
  assert.equal(f.inspect.prepare("DELETE FROM report_lease_audit WHERE state = 'received'").run().changes, 1)
  const page = f.results.collect(f.access, f.operationId, iso(2000))
  assert.equal(page.counts.success, 0)
  assert.equal(page.unbacked, 1)
  assert.equal(page.items[0].outcome, 'checking')
  assert.equal(f.inspect.prepare('SELECT COUNT(*) AS n FROM rollout_receipt').get().n, 0)
})

for (const damage of [
  'DELETE FROM rollout_receipt',
  "DELETE FROM rollout_result WHERE outcome = 'success'",
  "DELETE FROM report_lease_audit WHERE state = 'received'",
  "UPDATE rollout_receipt SET binding = 'different'",
  "UPDATE report_lease SET binding = 'different'",
  "UPDATE rollout_result SET sequence = sequence + 1 WHERE outcome = 'success'",
]) {
  test(`stored success requires matching evidence for read, history and replay: ${damage}`, t => {
    const f = received(t)
    const retry = createRolloutRetry({ db: f.inspect, organizationId: 'org' })
    f.time(900_000)
    const body = { operationId: randomUUID(), snapshotHash: f.snapshot.snapshotHash,
      reason: 'watch-expired', targets: [{ id: f.other.id, generation: f.other.generation }] }
    const replay = () => retry.retry(f.access, f.operationId, body)
    const original = replay()
    assert.deepEqual(replay(), original)
    assert.equal(f.results.read(f.access, f.operationId).counts.success, 1)
    assert.equal(f.inspect.prepare(damage).run().changes, 1)
    const unavailable = { status: 503, code: 'unavailable' }
    assert.throws(() => f.results.read(f.access, f.operationId), unavailable)
    assert.throws(() => retry.read(f.access, body.operationId), unavailable)
    assert.throws(() => retry.history(f.access, f.operationId), unavailable)
    assert.throws(replay, unavailable)
    assert.throws(() => createRolloutRetry({ db: f.inspect, organizationId: 'org' }), unavailable)
  })
}

test('retry of a failed attempt cannot outlive its audit evidence', t => {
  const f = fixture(t, 'a')
  const [device] = f.devices
  const { operationId } = f.startBatch(f.devices)
  const access = f.allow()
  const snapshot = f.retain.capture(access, { operationId, siteId: 's1', group: null })
  f.time(1000)
  f.claim(device)
  f.time(900_000)
  const retry = createRolloutRetry({ db: f.inspect, organizationId: 'org' })
  const body = { operationId: randomUUID(), snapshotHash: snapshot.snapshotHash,
    reason: 'attempt-expired', targets: [{ id: device.id, generation: device.generation }] }
  assert.equal(retry.retry(access, operationId, body).targetCount, 1)
  assert.equal(f.inspect.prepare("DELETE FROM report_lease_audit WHERE state = 'leased'").run().changes, 1)
  const unavailable = { status: 503, code: 'unavailable' }
  assert.throws(() => retry.read(access, body.operationId), unavailable)
  assert.throws(() => retry.history(access, operationId), unavailable)
  assert.throws(() => retry.retry(access, operationId, body), unavailable)
})

for (const damage of ['hash', 'outcome', 'result']) {
  test('retry rejects changed ' + damage + ' on read, history and replay', t => {
    const f = fixture(t, 'a')
    const [device] = f.devices
    const { operationId } = f.startBatch(f.devices)
    const access = f.allow()
    const snapshot = f.retain.capture(access, { operationId, siteId: 's1', group: null })
    f.time(1000)
    f.claim(device)
    f.time(900_000)
    const retry = createRolloutRetry({ db: f.inspect, organizationId: 'org' })
    const body = { operationId: randomUUID(), snapshotHash: snapshot.snapshotHash,
      reason: 'attempt-expired', targets: [{ id: device.id, generation: 1 }] }
    const replay = () => retry.retry(access, operationId, body)
    const saved = replay()
    assert.deepEqual(replay(), saved)
    const row = f.inspect.prepare('SELECT * FROM rollout_retry').get()
    const [target] = saved.targets
    if (damage === 'result') {
      f.inspect.exec("UPDATE rollout_result SET outcome = 'unreported', reason = 'watch-expired'")
    } else if (damage === 'hash') {
      f.inspect.prepare('UPDATE rollout_retry SET request_hash = ?').run('0'.repeat(64))
    } else {
      body.reason = 'watch-expired'
      const hash = createHash('sha256').update(JSON.stringify([
        row.organization_id, body.operationId, operationId, body.snapshotHash, row.actor_hash, body.reason,
        saved.createdAt, [[target.id, target.generation, target.binding, target.watchId, 'unreported', body.reason]],
      ])).digest('hex')
      f.inspect.prepare('UPDATE rollout_retry SET request_hash = ?, reason = ?').run(hash, body.reason)
      f.inspect.exec("UPDATE rollout_retry_target SET outcome = 'unreported', reason = 'watch-expired'")
      f.inspect.exec("UPDATE rollout_result SET outcome = 'unreported', reason = 'watch-expired', attempt = NULL")
    }
    const unavailable = { status: 503, code: 'unavailable' }
    assert.throws(() => retry.read(access, body.operationId), unavailable)
    assert.throws(() => retry.history(access, operationId), unavailable)
    assert.throws(replay, unavailable)
  })
}

test('historical collection excludes later receipts before and after success persistence', t => {
  const f = received(t)
  const collect = time => f.results.collect(f.access, f.operationId, iso(time))
  assert.equal(collect(1000).items[0].outcome, 'in-progress')
  assert.equal(f.inspect.prepare('SELECT count(*) AS n FROM rollout_receipt').get().n, 0)
  assert.equal(collect(1500).counts.success, 1)
  assert.equal(collect(1000).counts.success, 0)
  assert.equal(collect(2000).counts.success, 1)
})
