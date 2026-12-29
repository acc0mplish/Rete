import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { admin, device, fixture, start } from './tests/relay-alerts-fixture.mjs'
import { createRolloutRetain } from './registry/rollout-retain.mjs'
import { createRolloutResults } from './registry/rollout-results.mjs'
import { createRolloutRetry } from './registry/rollout-retry.mjs'

for (const kind of ['start', 'retry']) {
  test(`${kind} and rollout reserve operation IDs in both orders`, t => {
    const { db, registry } = fixture(t)
    const id = 'pc-1'
    const version = () => registry.detail(admin, id).device.editVersion
    registry.assign(admin, { targets: [{ id, editVersion: version() }], changes: { group: 'g1' } })
    const targets = [{ id, editVersion: version() }]
    const parent = randomUUID()
    registry.startWatchBatch(admin, { operationId: parent, targets })
    const access = { configured: admin, admin: true, allowed: new Set(['a']), revision: registry.me(admin).scopeRevision }
    const retain = createRolloutRetain({ db, organizationId: 'org' })
    const retry = createRolloutRetry({ db, organizationId: 'org' })
    const capture = { operationId: parent, siteId: 'a', group: 'g1' }
    const snapshot = retain.capture(access, capture)
    assert.deepEqual(registry.startWatchBatch(admin, { operationId: parent, targets }).operationId, parent)
    const selected = [{ id, generation: 1 }]
    const independent = { ...capture, operationId: randomUUID(), targets: selected }
    const saved = retain.capture(access, independent)
    t.mock.timers.setTime(start + 900_000)
    const page = registry.watchBatch(admin, parent, false, true)
    const { generation, watchId, state } = page.items[0]
    const { status, lastSequence } = page.followUp[0]
    const legacy = operationId => kind === 'start'
      ? registry.startWatchBatch(admin, { operationId, targets })
      : registry.retryWatchBatch(admin, parent, {
        operationId, snapshotHash: page.snapshotHash, asOf: page.asOf,
        targets: [{ id, generation, watchId, state, status, lastSequence }],
      })
    const rollout = operationId => retry.retry(access, parent, {
      operationId, snapshotHash: snapshot.snapshotHash, reason: 'watch-expired', targets: selected,
    })
    const first = randomUUID()
    const recorded = rollout(first)
    for (const reserved of [first, independent.operationId]) {
      assert.throws(() => legacy(reserved), { status: 409, code: 'stale-watch-batch' })
      assert.equal(db.prepare('SELECT 1 FROM report_watch_batch WHERE operation_id = ?').get(reserved), undefined)
    }
    assert.deepEqual(rollout(first), recorded)
    assert.deepEqual(retain.capture(access, independent), saved)
    const second = randomUUID()
    const created = legacy(second)
    assert.throws(() => rollout(second), { status: 409, code: 'stale-rollout-retry' })
    assert.deepEqual(legacy(second), created)
  })
}

for (const [includeAttempts, terminal] of [[false, 'closed'], [true, 'expired']]) {
  test(`backdated settlement (${terminal}) cannot change a retained expiry decision`, t => {
    const { db, registry } = fixture(t)
    const { id, generation, fingerprint } = device(1)
    const operationId = randomUUID()
    const editVersion = registry.detail(admin, id).device.editVersion
    registry.startWatchBatch(admin, { operationId, targets: [{ id, editVersion }] })
    const access = { configured: admin, admin: true, allowed: new Set(['a']), revision: registry.me(admin).scopeRevision }
    const options = { db, organizationId: 'org' }
    const { snapshotHash } = createRolloutRetain(options).capture(access, { operationId, siteId: 'a', group: null })
    const retry = createRolloutRetry(options)
    t.mock.timers.setTime(start + 1000)
    const lease = registry.reportLease(fingerprint, { action: 'claim', id, generation, sequence: 1, requestId: randomUUID() })
    assert.equal(lease.state, 'leased')
    t.mock.timers.setTime(start + 901_000)
    const body = { operationId: randomUUID(), snapshotHash, reason: 'attempt-expired', targets: [{ id, generation }] }
    const replay = () => retry.retry(access, operationId, body)
    const original = replay()
    assert.equal(original.targets[0].reason, 'attempt-expired')
    const proof = () => db.prepare('SELECT proof FROM rollout_retry_target WHERE operation_id = ?').get(body.operationId).proof
    const retained = proof()
    assert.ok(retained)
    const state = () => db.prepare('SELECT state FROM report_lease WHERE operation_id = ?').get(lease.operationId).state
    assert.equal(state(), 'leased')
    t.mock.timers.setTime(start + 900_500)
    // Reading attempts settles the overdue lease first. A plain watch read closes it on watch expiry.
    const page = registry.watchBatch(admin, operationId, includeAttempts)
    assert.equal(page.items[0].state, 'expired')
    assert.equal(state(), terminal)
    assert.equal(db.prepare('SELECT recorded_at FROM report_lease_audit WHERE operation_id = ? AND state = ?')
      .get(lease.operationId, terminal).recorded_at, new Date(start + 900_500).toISOString())
    assert.deepEqual(retry.read(access, body.operationId), original)
    const results = createRolloutResults(options)
    assert.equal(results.collect(access, operationId).items[0].reason, `attempt-${terminal}`)
    assert.deepEqual(retry.history(access, operationId).retries, [original])
    assert.deepEqual(replay(), original)
    assert.equal(proof(), retained)
  })
}

test('retry replay keeps later receipts separate from an earlier collection', t => {
  const devices = [device(1), device(2)]
  const { registry, db, submit } = fixture(t, devices)
  const operationId = randomUUID()
  registry.startWatchBatch(admin, { operationId, targets: devices.map(({ id }) =>
    ({ id, editVersion: registry.detail(admin, id).device.editVersion })) })
  const access = { configured: admin, admin: true, allowed: new Set(['a']), revision: registry.me(admin).scopeRevision }
  const options = { db, organizationId: 'org' }
  const { snapshotHash } = createRolloutRetain(options).capture(access, { operationId, siteId: 'a', group: null })
  const results = createRolloutResults(options)
  const retry = createRolloutRetry(options)
  t.mock.timers.setTime(start + 1500)
  submit(devices[0], 1)
  t.mock.timers.setTime(start + 901_000)
  const body = { operationId: randomUUID(), snapshotHash, reason: 'watch-expired',
    targets: [{ id: devices[1].id, generation: 1 }] }
  const saved = retry.retry(access, operationId, body)
  const past = results.collect(access, operationId, new Date(start + 1000).toISOString())
  assert.deepEqual(past.items.map(row => row.outcome), ['waiting', 'waiting'])
  assert.deepEqual(retry.read(access, body.operationId), saved)
  assert.deepEqual(retry.retry(access, operationId, body), saved)
  assert.equal(results.read(access, operationId).counts.success, 1)
})
