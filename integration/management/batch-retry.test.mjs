import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash, isOperationId, snapshotHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const devices = ['a', 'b', 'c'].map(letter => ({
  id: `pc-${letter}`, name: letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))
const [first, second, third] = devices
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const expiry = 900_000
const iso = offset => new Date(epoch + offset).toISOString()
const stale = { status: 409, code: 'stale-watch-batch' }
const missing = { status: 404, code: 'not-found' }
const invalid = { status: 400, code: 'invalid-watch-batch' }
const tables = [
  'report_watch', 'report_watch_scope', 'report_watch_audit', 'report_watch_batch',
  'report_watch_batch_target', 'report_watch_batch_retry', 'report_watch_batch_audit', 'report_watch_device_audit',
  'report_lease', 'report_lease_audit',
]

function fixture(t, { cancelled = false, leaseState } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-retry-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(selected = devices) {
    const registry = createRegistry({
      db, devices: selected, members: [admin, other, viewer], organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    })
    registries.push(registry)
    return registry
  }
  const registry = open()
  const time = offset => t.mock.timers.setTime(epoch + offset)
  function report(device, sequence) {
    assert.deepEqual(registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0',
    }), { accepted: true })
  }
  function watch(device, action, operationId = randomUUID()) {
    const { revision } = registry.reportWatch(admin, device.id)
    return registry.reportWatch(admin, device.id, { action, operationId, revision })
  }
  const startBody = (selected, operationId = randomUUID()) => ({
    operationId,
    targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
  })
  if (!cancelled) {
    time(-1)
    report(third, 3)
    time(0)
    report(second, 2)
  }
  const parentBody = startBody([third, first, second])
  const parentId = parentBody.operationId
  const parent = registry.startWatchBatch(admin, parentBody)
  if (leaseState) {
    const claimAt = cancelled ? 1_000 : expiry - 30_000
    time(claimAt)
    const { id, generation, fingerprint } = second
    const claim = { action: 'claim', id, generation, sequence: 3, requestId: randomUUID() }
    const { state, operationId, attempt } = registry.reportLease(fingerprint, claim)
    assert.equal(state, 'leased')
    assert.equal(operationId, parent.items[2].watchId)
    if (leaseState === 'started') {
      const started = registry.reportLease(fingerprint, { ...claim, action: 'start', operationId, attempt })
      assert.equal(started.state, 'started')
    }
    if (cancelled) time(claimAt + 1)
  }
  if (cancelled) {
    for (const [index, device] of [third, first, second].entries()) {
      watch(device, 'cancel', parent.items[index].watchId)
    }
  } else {
    time(expiry)
    if (leaseState) registry.watchBatch(admin, parentId, true)
  }
  const evidence = registry.watchBatch(admin, parentId, false, true)
  const request = (selected = [third, second], page = evidence) => ({
    operationId: randomUUID(), snapshotHash: page.snapshotHash, asOf: page.asOf,
    targets: selected.map(({ id }) => {
      const { generation, watchId, state } = page.items.find(item => item.id === id)
      const { status, lastSequence } = page.followUp.find(item => item.id === id)
      return { id, generation, watchId, state, status, lastSequence }
    }),
  })
  const rows = table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  return {
    inspect, registry, open, time, report, watch, parentId, evidence, request, startBody, rows,
    restart() {
      registry.close()
      registries.splice(registries.indexOf(registry), 1)
      return open()
    },
    snapshot: () => tables.map(rows),
    retry: (body, member = admin, connection = registry) => connection.retryWatchBatch(member, parentId, body),
  }
}

function rejectsWithoutWrites(f, attempt, error) {
  const before = f.snapshot()
  assert.throws(attempt, error)
  assert.deepEqual(f.snapshot(), before)
}

for (const [parentState, cancelled, unstartedState] of [
  ['cancelled', true, 'closed'],
  ['expired', false, 'expired'],
]) {
  test(`retry rejects a checking attempt on a ${parentState} parent, including after restart`, t => {
    const f = fixture(t, { cancelled, leaseState: 'started' })
    const mixed = f.request([third, second])
    const blocked = f.request([second])
    assert.equal(blocked.targets[0].state, parentState)
    assert.deepEqual(f.rows('report_lease').map(row => row.state), ['checking'])
    rejectsWithoutWrites(f, () => f.retry(mixed), stale)
    rejectsWithoutWrites(f, () => f.retry(blocked), stale)

    const reopened = f.restart()
    rejectsWithoutWrites(f, () => f.retry(blocked, admin, reopened), stale)
    const child = f.retry(f.request([third]), admin, reopened)
    assert.deepEqual(child.items.map(({ id, state }) => [id, state]), [[third.id, 'waiting']])
  })

  test(`retry allows a ${parentState} parent after an unstarted lease becomes ${unstartedState}`, t => {
    const f = fixture(t, { cancelled, leaseState: 'leased' })
    const body = f.request([second])
    assert.equal(body.targets[0].state, parentState)
    assert.deepEqual(f.rows('report_lease').map(row => [row.state, row.started_at]), [[unstartedState, null]])
    const child = f.retry(body)
    assert.deepEqual(child.items.map(({ id, state }) => [id, state]), [[second.id, 'waiting']])
  })
}

for (const [label, sql, value] of [
  ['invalid lease request ID', 'UPDATE report_lease SET request_id = ? WHERE operation_id = ?', 'invalid'],
  ['lease sequence equal to the watch baseline', 'UPDATE report_lease SET sequence = ? WHERE operation_id = ?', 2],
]) {
  test(`retry rejects ${label} without writes`, t => {
    const f = fixture(t, { leaseState: 'leased' })
    const body = f.request([third, second])
    const { watchId, lastSequence } = body.targets[1]
    assert.equal(lastSequence, 2)
    assert.deepEqual(f.rows('report_lease').map(row => [row.operation_id, row.state, row.sequence]),
      [[watchId, 'expired', 3]])
    assert.equal(f.inspect.prepare(sql).run(value, watchId).changes, 1)
    rejectsWithoutWrites(f, () => f.retry(body), stale)
  })
}

test('retry stores the ordered subset, link and audits, then replays after restart and fresh receipt', t => {
  const f = fixture(t)
  const body = f.request()
  assert.deepEqual(body.targets.map(({ state, status, lastSequence }) => [state, status, lastSequence]), [
    ['expired', 'long-unreported', 3], ['expired', 'delayed', 2],
  ])
  const child = f.retry(body)
  assert.equal(child.operationId, body.operationId)
  assert.equal(child.startedAt, iso(expiry))
  assert.equal(child.snapshotHash, snapshotHash([third, second]))
  const watchIds = child.items.map(item => item.watchId)
  assert.equal(new Set(watchIds).size, 2)
  assert.ok(watchIds.every(id => isOperationId(id) && !f.evidence.items.some(item => item.watchId === id)))
  assert.deepEqual(child.items, [third, second].map(({ id, generation }, index) => ({
    id, generation, state: 'waiting', watchId: watchIds[index], finishedAt: null, sequence: null,
  })))
  assert.deepEqual(f.rows('report_watch_batch_retry').map(row => ({ ...row })), [{
    operation_id: body.operationId, parent_operation_id: f.parentId,
    parent_snapshot_hash: body.snapshotHash, checked_at: body.asOf,
  }])
  f.time(expiry + 1)
  f.report(third, 4)
  f.time(expiry + 120_001)
  const reopened = f.open()
  const before = f.snapshot()
  assert.deepEqual(f.retry(body, admin, reopened), {
    ...child,
    scopeRevision: reopened.me(admin).scopeRevision,
    items: [{ ...child.items[0], state: 'received', finishedAt: iso(expiry + 1), sequence: 4 }, child.items[1]],
  })
  const after = f.snapshot()
  const auditIndex = tables.indexOf('report_watch_batch_audit')
  assert.deepEqual(after.filter((_, index) => index !== auditIndex),
    before.filter((_, index) => index !== auditIndex))
  const audits = f.rows('report_watch_batch_audit').map(row =>
    [row.operation_id, row.actor_hash, row.recorded_at, row.action, row.target_count])
  const actor = actorHash(admin)
  assert.deepEqual(audits.slice(0, 2), [
    [f.parentId, actor, iso(0), 'start', 3],
    [f.parentId, actor, iso(expiry), 'read', 3],
  ])
  assert.deepEqual(audits.slice(2, 4).sort(), [
    [f.parentId, actor, iso(expiry), 'read', 3],
    [body.operationId, actor, iso(expiry), 'start', 2],
  ].sort())
  assert.deepEqual(audits.slice(4), [[body.operationId, actor, iso(expiry + 120_001), 'replay', 2]])
})

for (const [age, expected] of [[-1, stale], [120_000, null], [120_001, stale]]) {
  test(`retry evidence age ${age}ms`, t => {
    const f = fixture(t)
    const body = f.request([first])
    f.time(expiry + age)
    if (expected) rejectsWithoutWrites(f, () => f.retry(body), expected)
    else assert.equal(f.retry(body).startedAt, iso(expiry + age))
  })
}

for (const [label, change] of [
  ['invented timestamp', f => ({ ...f.request(), asOf: iso(expiry - 1) })],
  ['wrong snapshot', f => ({ ...f.request(), snapshotHash: '0'.repeat(64) })],
  ['incorrect evidence', f => {
    const body = f.request()
    return { ...body, targets: [body.targets[0], { ...body.targets[1], lastSequence: 1 }] }
  }],
  ['reordered subset', f => f.request([second, third])],
  ['missing batch read audit', f => {
    f.inspect.exec("DELETE FROM report_watch_batch_audit WHERE action = 'read'")
    return f.request()
  }],
  ['device audit from a different actor', f => {
    f.inspect.prepare('UPDATE report_watch_device_audit SET actor_hash = ? WHERE id = ?')
      .run(actorHash(other), second.id)
    return f.request()
  }],
  ['later report', f => {
    f.time(expiry + 1)
    f.report(second, 3)
    return f.request()
  }],
  ['suspension', f => {
    f.time(expiry + 1)
    const { revision } = f.registry.detail(admin, second.id).device.reportControl
    f.registry.controlReport(admin, second.id, { action: 'suspend', revision })
    return f.request()
  }],
  ['active outage', f => {
    f.inspect.exec("UPDATE site_review_outage SET active = 1 WHERE site = 's1'")
    return f.request()
  }],
  ['newer watch already cancelled', f => {
    f.time(expiry + 1)
    const operationId = randomUUID()
    f.watch(second, 'start', operationId)
    f.watch(second, 'cancel', operationId)
    return f.request()
  }],
]) {
  test(`retry rejects ${label} atomically`, t => {
    const f = fixture(t)
    const body = change(f)
    rejectsWithoutWrites(f, () => f.retry(body), stale)
  })
}

test('site outage rejects a prior retry, preserves report evidence, and a new report keeps the retry stale', t => {
  const f = fixture(t)
  const body = f.request([second])
  assert.deepEqual(body.targets.map(({ state, status, lastSequence }) => [state, status, lastSequence]), [
    ['expired', 'delayed', 2],
  ])

  f.time(expiry + 1)
  f.inspect.exec("UPDATE site_review_outage SET active = 1 WHERE site = 's1'")
  rejectsWithoutWrites(f, () => f.retry(body), stale)

  const duringOutage = f.registry.watchBatch(admin, f.parentId, false, true)
  assert.equal(duringOutage.asOf, iso(expiry + 1))
  assert.equal(duringOutage.snapshotHash, f.evidence.snapshotHash)
  assert.deepEqual(duringOutage.items, f.evidence.items)
  assert.deepEqual(duringOutage.followUp, f.evidence.followUp.map(item => ({ ...item, status: 'outage' })))

  f.time(expiry + 2)
  f.inspect.exec("UPDATE site_review_outage SET active = 0 WHERE site = 's1'")
  f.report(second, 3)
  rejectsWithoutWrites(f, () => f.retry(body), stale)

  const recovered = f.registry.watchBatch(admin, f.parentId, false, true)
  assert.deepEqual(recovered.items, f.evidence.items)
  assert.deepEqual(recovered.followUp.find(item => item.id === second.id), {
    id: second.id, status: 'normal', lastReportAt: iso(expiry + 2), lastSequence: 3,
  })
})

test('retry rejects current status substituted for status at read time', t => {
  const f = fixture(t)
  const body = f.request([second])
  f.time(expiry + 1)
  assert.equal(body.targets[0].status, 'delayed')
  body.targets[0].status = 'long-unreported'
  rejectsWithoutWrites(f, () => f.retry(body), stale)
})

for (const offset of [0, 10]) {
  test(`retry rejects a report received ${offset}ms after cancellation even when delayed at read time`, t => {
    const f = fixture(t, { cancelled: true })
    f.time(offset)
    f.report(first, 1)
    f.time(900_000)
    const page = f.registry.watchBatch(admin, f.parentId, false, true)
    const body = f.request([first], page)
    assert.equal(body.targets[0].status, 'delayed')
    rejectsWithoutWrites(f, () => f.retry(body), stale)
  })
}

test('retry requires the original administrator and every parent binding, including omitted devices', t => {
  const f = fixture(t)
  const body = f.request()
  rejectsWithoutWrites(f, () => f.retry(body, other), missing)
  rejectsWithoutWrites(f, () => f.retry(body, viewer), { status: 403, code: 'forbidden' })
  const child = f.retry(body)
  assert.equal(child.items.length, 2)
  const reopened = f.open([{ ...first, generation: 2, fingerprint: 'd'.repeat(64) }, second, third])
  rejectsWithoutWrites(f, () => f.retry(body, admin, reopened), missing)
  rejectsWithoutWrites(f, () => f.retry(f.request(), admin, reopened), missing)
})

test('duplicate targets and cross-kind or conflicting operation IDs cannot replay', t => {
  const f = fixture(t)
  const body = f.request()
  rejectsWithoutWrites(f, () => f.retry({ ...body, targets: [body.targets[0], body.targets[0]] }), invalid)
  const ordinary = f.startBody([first])
  f.registry.startWatchBatch(admin, ordinary)
  rejectsWithoutWrites(f, () => f.retry({ ...body, operationId: ordinary.operationId }), stale)
  f.retry(body)
  rejectsWithoutWrites(f, () => f.retry({ ...body, targets: body.targets.slice(0, 1) }), stale)
  rejectsWithoutWrites(f, () => f.registry.startWatchBatch(admin, f.startBody([third, second], body.operationId)), stale)
})

for (const [label, trigger] of [
  ['retry link', 'BEFORE INSERT ON report_watch_batch_retry'],
  ['second child target', 'BEFORE INSERT ON report_watch_batch_target WHEN NEW.ordinal = 1'],
  ['child start audit', "BEFORE INSERT ON report_watch_batch_audit WHEN NEW.action = 'start'"],
  ['parent read audit', "BEFORE INSERT ON report_watch_batch_audit WHEN NEW.action = 'read'"],
]) {
  test(`retry rolls back an ignored ${label} write and can use the same ID again`, t => {
    const f = fixture(t)
    const body = f.request()
    f.inspect.exec(`CREATE TRIGGER ignore_write ${trigger} BEGIN SELECT RAISE(IGNORE); END`)
    rejectsWithoutWrites(f, () => f.retry(body), error => error instanceof Error &&
      (error.status === undefined || error.status === 503))
    f.inspect.exec('DROP TRIGGER ignore_write')
    assert.equal(f.retry(body).operationId, body.operationId)
  })
}

for (const [label, trigger, mutation] of [
  ['parent audit deletes the new link', 'AFTER INSERT ON report_watch_batch_audit', (f, body) => `
    WHEN NEW.operation_id = '${f.parentId}' AND NEW.action = 'read'
    BEGIN
      DELETE FROM report_watch_batch_retry WHERE operation_id = '${body.operationId}';
    END
  `],
  ['link insert changes a prior audit', 'AFTER INSERT ON report_watch_batch_retry', f => `
    BEGIN
      UPDATE report_watch_batch_audit SET target_count = target_count + 1
      WHERE operation_id = '${f.parentId}' AND action = 'start';
    END
  `],
  ['child insert deletes the new parent device audit', 'AFTER INSERT ON report_watch_batch', (f, body) => `
    WHEN NEW.operation_id = '${body.operationId}'
    BEGIN
      DELETE FROM report_watch_device_audit
      WHERE operation_id = '${f.parentId}' AND id = '${third.id}' AND recorded_at = NEW.started_at;
    END
  `],
]) {
  test(`retry rolls back when ${label}`, t => {
    const f = fixture(t)
    const body = f.request([third])
    f.time(expiry + 1)
    f.inspect.exec(`CREATE TRIGGER alter_retry_write ${trigger} ${mutation(f, body)}`)
    rejectsWithoutWrites(f, () => f.retry(body), error => error instanceof Error && error.status === undefined)
    f.inspect.exec('DROP TRIGGER alter_retry_write')
    assert.equal(f.retry(body).operationId, body.operationId)
    assert.equal(f.retry(body).operationId, body.operationId)
  })
}

for (const [label, sql] of [
  ['missing link', 'DELETE FROM report_watch_batch_retry WHERE operation_id = ?'],
  ['exclusion', "UPDATE report_watch_batch_target SET watch_id = NULL, exclusion = 'busy' WHERE operation_id = ? AND ordinal = 0"],
  ['reordered targets', `UPDATE report_watch_batch_target SET ordinal = -ordinal - 1 WHERE operation_id = ?`],
]) {
  test(`retry replay rejects child with ${label} before auditing`, t => {
    const f = fixture(t, { cancelled: true })
    const body = f.request()
    f.retry(body)
    f.inspect.prepare(sql).run(body.operationId)
    if (label === 'reordered targets') {
      f.inspect.prepare('UPDATE report_watch_batch_target SET ordinal = ordinal + 2 WHERE operation_id = ?')
        .run(body.operationId)
    }
    rejectsWithoutWrites(f, () => f.retry(body), stale)
  })
}

test('retry replay rejects a valid watch for an unrequested device', t => {
  const f = fixture(t, { cancelled: true })
  const body = f.request([third])
  const child = f.retry(body)
  const replacementId = randomUUID()
  f.watch(first, 'start', replacementId)
  const { binding } = f.inspect.prepare('SELECT binding FROM report_watch WHERE operation_id = ?')
    .get(replacementId)
  f.inspect.prepare(`
    UPDATE report_watch_batch_target SET id = ?, binding = ?, watch_id = ? WHERE operation_id = ?
  `).run(first.id, binding, replacementId, body.operationId)
  assert.equal(f.registry.watchBatch(admin, child.operationId).items[0].id, first.id)
  rejectsWithoutWrites(f, () => f.retry(body), stale)
})
