import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const devices = Array.from({ length: 5 }, (_, index) => ({
  id: `pc-${index}`, name: `PC ${index}`, site: 's1', generation: 1,
  fingerprint: String(index).repeat(64),
}))
const [first, second, third, fourth, fifth] = devices
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-attempts-'))
  const db = join(directory, 'registry.db')
  const inspect = new DatabaseSync(db)
  const opened = []
  function open(selected = devices) {
    const registry = createRegistry({
      db, devices: selected, members: [admin, other, viewer],
      organization: { id: 'org', label: 'Organization' }, sites: [{ id: 's1', label: 'Seoul' }],
    })
    opened.push(registry)
    return registry
  }
  t.after(() => {
    for (const registry of opened.reverse()) registry.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })

  const registry = open()
  const rows = table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  return {
    inspect, open, registry, rows,
    time: offset => t.mock.timers.setTime(epoch + offset),
    read: (operationId, member = admin) => registry.watchBatch(member, operationId, true),
    batch(selected = [first, second]) {
      return registry.startWatchBatch(admin, {
        operationId: randomUUID(),
        targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
      })
    },
    individual({ id }, action = 'start', operationId = randomUUID()) {
      const { revision } = registry.reportWatch(admin, id)
      return registry.reportWatch(admin, id, { action, operationId, revision }).watch
    },
    suspend({ id }) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action: 'suspend', revision })
    },
    claim({ id, fingerprint, generation }, sequence) {
      const body = { action: 'claim', id, generation, sequence, requestId: randomUUID() }
      const result = registry.reportLease(fingerprint, body)
      assert.equal(result.state, 'leased')
      return {
        ...result,
        start() {
          const { operationId, attempt } = result
          assert.equal(registry.reportLease(fingerprint, { ...body, action: 'start', operationId, attempt }).state, 'started')
        },
      }
    },
    report({ id, fingerprint, generation }, sequence) {
      assert.deepEqual(registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0' }),
        { accepted: true })
    },
    snapshot: () => ['report_watch', 'report_watch_audit', 'report_lease', 'report_lease_audit',
      'report_watch_batch', 'report_watch_batch_target', 'report_watch_batch_audit'].map(rows),
  }
}

test('selected read requires authentication, admin, author, and every original binding', t => {
  const f = fixture(t)
  f.suspend(second)
  const { operationId } = f.batch()
  const before = f.snapshot()
  assert.throws(() => f.read(operationId, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => f.read(operationId, viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => f.read(operationId, other), { status: 404, code: 'not-found' })
  assert.deepEqual(f.snapshot(), before)

  const reopened = f.open([first, { ...second, generation: 2, fingerprint: 'a'.repeat(64) }])
  const replaced = f.snapshot()
  assert.throws(() => reopened.watchBatch(admin, operationId, true), { status: 404, code: 'not-found' })
  assert.deepEqual(f.snapshot(), replaced)
})

test('selected read aligns mixed results in target order and retains the original watch attempts', t => {
  const f = fixture(t)
  f.suspend(first)
  const busy = f.individual(second)
  assert.equal(f.claim(second, 7).operationId, busy.operationId)
  const started = f.batch([third, second, fifth, first, fourth])
  const [matched, excludedBusy, empty, excludedSuspended, different] = started.items
  assert.equal(excludedBusy.state, 'busy')
  assert.equal(excludedSuspended.state, 'suspended')
  assert.deepEqual(f.registry.watchBatch(admin, started.operationId), started)

  f.time(1_000)
  assert.equal(f.claim(third, 8).operationId, matched.watchId)
  f.time(61_000)
  f.claim(third, 9).start()
  f.claim(fourth, 10).start()
  f.time(62_000)
  f.report(third, 9)
  f.report(fourth, 11)
  const later = f.individual(third)
  assert.equal(f.claim(third, 12).operationId, later.operationId)

  const plain = f.registry.watchBatch(admin, started.operationId)
  assert.equal(Object.hasOwn(plain, 'attempts'), false)
  assert.equal(Object.hasOwn(plain, 'asOf'), false)
  assert.deepEqual(plain.items.map(({ state, sequence }) => [state, sequence]), [
    ['received', 9], ['busy', null], ['waiting', null], ['suspended', null], ['received', 11],
  ])

  const auditCount = f.rows('report_watch_batch_audit').length
  assert.deepEqual(f.read(started.operationId), {
    ...plain, asOf: iso(62_000),
    attempts: [
      { id: matched.id, watchId: matched.watchId, attempts: [
        { attempt: 1, state: 'expired', sequence: 8, claimedAt: iso(1_000), startedAt: null, expiresAt: iso(61_000) },
        { attempt: 2, state: 'received', sequence: 9, claimedAt: iso(61_000), startedAt: iso(61_000), expiresAt: iso(121_000) },
      ] },
      { id: excludedBusy.id, watchId: null, attempts: [] },
      { id: empty.id, watchId: empty.watchId, attempts: [] },
      { id: excludedSuspended.id, watchId: null, attempts: [] },
      { id: different.id, watchId: different.watchId, attempts: [
        { attempt: 1, state: 'checking', sequence: 10, claimedAt: iso(61_000), startedAt: iso(61_000), expiresAt: iso(121_000) },
      ] },
    ],
  })
  const audits = f.rows('report_watch_batch_audit')
  assert.equal(audits.length, auditCount + 1)
  const { operation_id, action, target_count, recorded_at } = audits.at(-1)
  assert.deepEqual([operation_id, action, target_count, recorded_at], [started.operationId, 'read', 5, iso(62_000)])
})

test('selected read settles attempts before watch expiry and rolls both back on batch read audit failure', t => {
  const f = fixture(t)
  const { operationId } = f.batch()
  f.time(870_000)
  f.claim(first, 1)
  f.claim(second, 2).start()
  f.time(900_000)
  f.inspect.exec(`CREATE TRIGGER reject_batch_read BEFORE INSERT ON report_watch_batch_audit
    WHEN NEW.action = 'read' BEGIN SELECT RAISE(ABORT, 'batch read audit rejected'); END`)
  const before = f.snapshot()
  assert.throws(() => f.read(operationId), /batch read audit rejected/)
  assert.deepEqual(f.snapshot(), before)
  f.inspect.exec('DROP TRIGGER reject_batch_read')

  const view = f.read(operationId)
  assert.equal(view.asOf, iso(900_000))
  assert.deepEqual(view.items.map(({ state, finishedAt }) => [state, finishedAt]),
    [['expired', view.asOf], ['expired', view.asOf]])
  assert.deepEqual(view.attempts.map(row => row.attempts[0].state), ['expired', 'checking'])
  for (const table of ['report_watch_audit', 'report_lease_audit']) {
    assert.deepEqual(f.rows(table).slice(-2).map(row => row.recorded_at), [view.asOf, view.asOf])
  }
  assert.equal(f.rows('report_watch_batch_audit').at(-1).recorded_at, view.asOf)
})

test('clock reversal transitions an active lease to checking and preserves interrupted completion', t => {
  const f = fixture(t)
  f.time(100)
  const { operationId } = f.batch([first])
  f.time(200)
  f.claim(first, 1).start()
  f.time(0)
  const view = f.read(operationId)
  assert.equal(view.asOf, iso(0))
  assert.equal(view.items[0].state, 'interrupted')
  assert.equal(view.items[0].finishedAt, iso(100))
  assert.deepEqual(view.attempts[0].attempts, [
    { attempt: 1, state: 'checking', sequence: 1, claimedAt: iso(200), startedAt: iso(200), expiresAt: iso(60_200) },
  ])
  const { asOf, ...settled } = view
  f.time(-1)
  assert.deepEqual(f.read(operationId), { ...settled, asOf: iso(-1) })
  assert.equal(f.rows('report_lease_audit').filter(row => row.state === 'checking').length, 1)
  assert.equal(f.rows('report_watch_audit').filter(row => row.state === 'interrupted').length, 1)
})

for (const [label, sql] of [
  ['all attempt rows missing', 'DELETE FROM report_lease WHERE operation_id = ?'],
  ['last attempt row missing', 'DELETE FROM report_lease WHERE operation_id = ? AND attempt = 2'],
  ['attempt binding mismatch', "UPDATE report_lease SET binding = 'wrong' WHERE operation_id = ? AND attempt = 2"],
  ['attempt number mismatch', 'UPDATE report_lease_audit SET attempt = 3 WHERE operation_id = ? AND attempt = 2'],
  ['latest audited state mismatch', "UPDATE report_lease_audit SET state = 'started' WHERE operation_id = ? AND attempt = 2"],
  ['invalid request id', "UPDATE report_lease SET request_id = 'bad' WHERE operation_id = ? AND attempt = 2"],
  ['missing watch start audit', "DELETE FROM report_watch_audit WHERE operation_id = ? AND state = 'waiting'"],
  ['changed watch start actor', "UPDATE report_watch_audit SET actor = 'system' WHERE operation_id = ? AND state = 'waiting'"],
]) {
  test(`selected read rejects ${label} and rolls back earlier target settlement`, t => {
    const f = fixture(t)
    const { operationId, items } = f.batch()
    f.claim(first, 1).start()
    f.claim(second, 2)
    f.time(60_000)
    assert.equal(f.claim(second, 3).attempt, 2)
    f.inspect.prepare(sql).run(items[1].watchId)
    f.time(900_000)
    const before = f.snapshot()
    assert.throws(() => f.read(operationId), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [label, sql, ...parameters] of [
  ['missing first claim audit', "DELETE FROM report_lease_audit WHERE operation_id = ? AND attempt = 1 AND state = 'leased'"],
  ['changed first claim audit time', `UPDATE report_lease_audit SET recorded_at = ?
    WHERE operation_id = ? AND attempt = 1 AND state = 'leased'`, iso(1)],
  ['duplicate first claim audit', `INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
    SELECT operation_id, attempt, state, recorded_at FROM report_lease_audit
    WHERE operation_id = ? AND attempt = 1 AND state = 'leased'`],
  ['prior expiry audit after the next claim', `UPDATE report_lease_audit SET recorded_at = ?
    WHERE operation_id = ? AND attempt = 1 AND state = 'expired'`, iso(60_001)],
]) {
  test(`selected read rejects ${label} and restores batch settlement after repair`, t => {
    const f = fixture(t)
    const { operationId, items } = f.batch()
    const watchId = items[1].watchId
    f.claim(second, 2)
    f.time(1)
    f.claim(first, 1).start()
    f.time(60_000)
    const retry = f.claim(second, 3)
    assert.equal(retry.attempt, 2)
    retry.start()

    // Equal expiry and next claim timestamps are valid.
    const healthy = f.read(operationId)
    assert.deepEqual(healthy.attempts[1].attempts.map(({ state }) => state), ['expired', 'started'])
    const plain = f.registry.watchBatch(admin, operationId)
    const originalAudits = f.rows('report_lease_audit').filter(row => row.operation_id === watchId)
    const originalLeases = f.rows('report_lease')
    assert.deepEqual(originalAudits.map(({ attempt, state, recorded_at }) => [attempt, state, recorded_at]), [
      [1, 'leased', iso(0)], [1, 'expired', iso(60_000)],
      [2, 'leased', iso(60_000)], [2, 'started', iso(60_000)],
    ])

    assert.equal(f.inspect.prepare(sql).run(...parameters, watchId).changes, 1)
    assert.deepEqual(f.rows('report_lease'), originalLeases)
    assert.deepEqual(
      f.rows('report_lease_audit').filter(row => row.operation_id === watchId && row.attempt === 2),
      originalAudits.filter(row => row.attempt === 2),
    )
    assert.deepEqual(f.registry.watchBatch(admin, operationId), plain)

    f.time(900_000)
    const before = f.snapshot()
    assert.throws(() => f.read(operationId), unavailable)
    assert.deepEqual(f.snapshot(), before)

    f.inspect.prepare('DELETE FROM report_lease_audit WHERE operation_id = ? AND attempt = 1').run(watchId)
    const restore = f.inspect.prepare(`INSERT INTO report_lease_audit
      (ordinal, operation_id, attempt, state, recorded_at) VALUES (?, ?, ?, ?, ?)`)
    for (const { ordinal, attempt, state, recorded_at } of originalAudits.filter(row => row.attempt === 1)) {
      restore.run(ordinal, watchId, attempt, state, recorded_at)
    }

    const repaired = f.read(operationId)
    assert.equal(repaired.asOf, iso(900_000))
    assert.deepEqual(repaired.items.map(({ state }) => state), ['expired', 'expired'])
    assert.deepEqual(
      repaired.attempts.map(({ attempts }) => attempts.map(({ state }) => state)),
      [['checking'], ['expired', 'checking']],
    )
    assert.deepEqual(f.rows('report_lease_audit').slice(-2).map(({ state, recorded_at }) => [state, recorded_at]),
      [['checking', repaired.asOf], ['checking', repaired.asOf]])
    const batchAudits = f.rows('report_watch_batch_audit')
    assert.equal(batchAudits.length, before.at(-1).length + 1)
    assert.equal(batchAudits.at(-1).recorded_at, repaired.asOf)
  })
}
