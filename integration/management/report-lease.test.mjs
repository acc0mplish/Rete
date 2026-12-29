import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const second = { ...pc, id: 'pc2', fingerprint: 'b'.repeat(64) }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const idle = { state: 'idle' }
const forbidden = { status: 403, code: 'forbidden' }
const invalid = { status: 400, code: 'invalid-report-lease' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-lease-'))
  const db = join(directory, 'registry.db')
  const inspect = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen(device = pc) {
    registry?.close()
    registry = null
    registry = createRegistry({
      db, devices: [device, second], members: [admin], organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    })
  }
  const watch = (device = pc) => registry.reportWatch(admin, device.id)
  const rows = table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  reopen()
  return {
    inspect, reopen, watch, rows,
    time: offset => t.mock.timers.setTime(epoch + offset),
    writeWatch(action = 'start', operationId = randomUUID()) {
      return registry.reportWatch(admin, pc.id, { action, operationId, revision: watch().revision }).watch
    },
    batch() {
      return registry.startWatchBatch(admin, {
        operationId: randomUUID(),
        targets: [pc, second].map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
      })
    },
    suspend() {
      const { revision } = registry.detail(admin, pc.id).device.reportControl
      registry.controlReport(admin, pc.id, { action: 'suspend', revision })
    },
    lease: (body, fingerprint = pc.fingerprint) => registry.reportLease(fingerprint, body),
    report: (sequence, device = pc) => registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'windows', version: '1.0.0',
    }),
    audit: () => rows('report_lease_audit').map(({ operation_id, attempt, state }) => [operation_id, attempt, state]),
  }
}

const claim = (sequence = 1, { id, generation } = pc) =>
  ({ action: 'claim', id, generation, requestId: randomUUID(), sequence })
const start = (request, { operationId, attempt }) => ({ ...request, action: 'start', operationId, attempt })
const leased = (operationId, attempt = 1, deadline = 60_000) =>
  ({ state: 'leased', operationId, attempt, expiresAt: iso(deadline) })
const states = f => f.rows('report_lease').map(row => row.state)
const leaseSnapshot = f => ['installation', 'report_watch', 'report_watch_audit',
  'report_lease', 'report_lease_audit'].map(f.rows)

function assertHistoryRejected(f, ...commands) {
  const before = leaseSnapshot(f)
  for (const restart of [false, true]) {
    if (restart) f.reopen()
    assert.deepEqual(leaseSnapshot(f), before)
    for (const body of commands) {
      assert.throws(() => f.lease(body), unavailable)
      assert.deepEqual(leaseSnapshot(f), before)
    }
  }
}

test('waiting audit mismatch blocks the first lease across restart', t => {
  const f = fixture(t)
  f.writeWatch()
  f.inspect.exec("UPDATE report_watch_audit SET actor = 'wrong-actor'")
  assertHistoryRejected(f, claim())
})

for (const [fault, sql] of [
  ['waiting audit timestamp mismatch',
    `UPDATE report_watch_audit SET recorded_at = '${iso(1)}'`],
  ['missing active lease audit', 'DELETE FROM report_lease_audit WHERE attempt = 2'],
  ['noncanonical lease audit timestamp',
    "UPDATE report_lease_audit SET recorded_at = '2026-05-01T12:01:00Z' WHERE attempt = 2"],
  ['orphan audit',
    `INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
      SELECT operation_id, 3, 'leased', recorded_at FROM report_lease_audit WHERE attempt = 2`],
  ['prior start audit',
    `INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
      SELECT operation_id, attempt, 'started', recorded_at FROM report_lease_audit WHERE attempt = 2`],
  ['start timestamp on an active lease',
    `UPDATE report_lease SET started_at = '${iso(60_000)}' WHERE attempt = 2`],
  ['missing previous attempt', 'DELETE FROM report_lease WHERE attempt = 1'],
  ['missing previous expiry audit',
    "DELETE FROM report_lease_audit WHERE attempt = 1 AND state = 'expired'"],
  ['lease binding mismatch', "UPDATE report_lease SET binding = 'wrong-binding' WHERE attempt = 2"],
]) {
  test(`${fault} blocks replay, start and replacement across restart`, t => {
    const f = fixture(t)
    const { operationId } = f.writeWatch()
    assert.deepEqual(f.lease(claim()), leased(operationId))
    f.time(60_000)
    const request = claim()
    const active = leased(operationId, 2, 120_000)
    assert.deepEqual(f.lease(request), active)
    f.inspect.exec(sql)
    f.time(61_000)
    assertHistoryRejected(f, request, start(request, active))
    f.time(120_000)
    assertHistoryRejected(f, claim())
  })
}

test('missing latest expiry audit commits checking and blocks replacement across restart', t => {
  const f = fixture(t)
  const { operationId } = f.writeWatch()
  const request = claim()
  const active = leased(operationId)
  assert.deepEqual(f.lease(request), active)
  f.time(60_000)
  assert.deepEqual(f.lease(start(request, active)), idle)
  assert.deepEqual(states(f), ['expired'])
  f.inspect.exec("DELETE FROM report_lease_audit WHERE state = 'expired'")

  assert.deepEqual(f.lease(claim()), idle)
  assert.deepEqual(states(f), ['checking'])
  assert.deepEqual(f.audit(), [[operationId, 1, 'leased'], [operationId, 1, 'checking']])
  const before = leaseSnapshot(f)
  f.reopen()
  assert.deepEqual(f.lease(claim()), idle)
  assert.deepEqual(leaseSnapshot(f), before)
})

test('missing first lease audit rolls back expiry and replacement until history is repaired', t => {
  const f = fixture(t)
  const { operationId } = f.writeWatch()
  const request = claim()
  const first = leased(operationId)
  assert.deepEqual(f.lease(request), first)
  const [audit] = f.rows('report_lease_audit')
  f.inspect.prepare('DELETE FROM report_lease_audit WHERE ordinal = ?').run(audit.ordinal)
  f.time(1_000)
  assertHistoryRejected(f, request, start(request, first))

  f.time(60_000)
  const replacement = claim()
  assertHistoryRejected(f, replacement)
  assert.deepEqual(states(f), ['leased'])
  assert.deepEqual(f.audit(), [])

  f.inspect.prepare(`INSERT INTO report_lease_audit (ordinal, operation_id, attempt, state, recorded_at)
    VALUES (?, ?, ?, ?, ?)`).run(audit.ordinal, audit.operation_id, audit.attempt, audit.state, audit.recorded_at)
  f.reopen()
  const next = leased(operationId, 2, 120_000)
  assert.deepEqual(f.lease(replacement), next)
  const startBody = start(replacement, next)
  assert.deepEqual(f.lease(startBody), { ...next, state: 'started' })
  assert.deepEqual(f.lease(startBody), idle)
  f.reopen()
  assert.deepEqual(f.lease(startBody), idle)
  assert.deepEqual(f.audit(), [
    [operationId, 1, 'leased'], [operationId, 1, 'expired'],
    [operationId, 2, 'leased'], [operationId, 2, 'started'],
  ])
})

test('validates the exact body, authenticated binding, generation, sequence and suspension', t => {
  const f = fixture(t)
  const request = claim(5)
  const startBody = start(request, leased(randomUUID()))
  for (const body of [null, [], { ...request, extra: true }, { ...request, action: 'other' },
    { ...request, id: 'invalid/id' }, { ...request, requestId: request.requestId.toUpperCase() },
    { ...request, generation: 0 }, { ...request, sequence: Number.MAX_SAFE_INTEGER + 1 },
    { ...request, sequence: '5' }, { ...startBody, operationId: 'bad' },
    { ...startBody, attempt: 0 }, { ...startBody, attempt: 4 }, { ...startBody, action: 'claim' },
    { ...request, action: 'start' }]) {
    assert.throws(() => f.lease(body), invalid)
  }
  assert.throws(() => f.lease(request, 'c'.repeat(64)), forbidden)
  assert.throws(() => f.lease(request, second.fingerprint), forbidden)
  assert.throws(() => f.lease({ ...request, generation: 2 }), forbidden)
  assert.deepEqual(f.lease(request), idle)
  assert.deepEqual(f.report(5), { accepted: true })
  const watch = f.writeWatch()
  for (const sequence of [4, 5]) assert.deepEqual(f.lease(claim(sequence)), idle)
  assert.deepEqual(f.lease(claim(6)), leased(watch.operationId))
  f.suspend()
  assert.throws(() => f.lease(claim(7)), forbidden)
  assert.deepEqual(states(f), ['closed'])
  assert.equal(f.watch().watch.state, 'interrupted')
})

test('claim replays across restart and start ACK can only be issued once', t => {
  const f = fixture(t)
  const { operationId } = f.writeWatch()
  const request = claim()
  const expected = leased(operationId)
  assert.deepEqual(f.lease(request), expected)
  f.time(1_000)
  assert.deepEqual(f.lease(request), expected)
  assert.deepEqual(f.lease(claim()), idle)
  assert.deepEqual(f.lease({ ...request, sequence: 2 }), idle)
  f.reopen()
  assert.deepEqual(f.lease(request), expected)
  const startBody = start(request, expected)
  for (const stale of [
    { operationId: randomUUID() }, { attempt: 2 }, { requestId: randomUUID() }, { sequence: 2 },
  ]) {
    assert.deepEqual(f.lease({ ...startBody, ...stale }), idle)
  }
  assert.deepEqual(f.lease(startBody), { ...expected, state: 'started' })
  assert.deepEqual(f.lease(startBody), idle)
  f.reopen()
  assert.deepEqual(f.lease(request), idle)
  assert.deepEqual(f.lease(startBody), idle)
  assert.deepEqual(f.lease(claim(2)), idle)
  assert.deepEqual(f.audit(), [[operationId, 1, 'leased'], [operationId, 1, 'started']])
})

test('batch members lease their own watch and ordinary reports still complete an unleased watch', t => {
  const f = fixture(t)
  const { items } = f.batch()
  const [firstWatch, secondWatch] = items
  const firstRequest = claim()
  const secondRequest = claim(2, second)
  const firstLease = leased(firstWatch.watchId)
  assert.deepEqual(f.lease(firstRequest), firstLease)
  assert.deepEqual(f.lease(secondRequest, second.fingerprint), leased(secondWatch.watchId))
  assert.deepEqual(f.lease(start(firstRequest, firstLease)), { ...firstLease, state: 'started' })
  assert.deepEqual(f.report(1), { accepted: true })
  assert.deepEqual(f.report(2, second), { accepted: true })
  assert.equal(f.watch().watch.sequence, 1)
  assert.equal(f.watch(second).watch.sequence, 2)
  assert.deepEqual(states(f), ['received', 'closed'])
  f.writeWatch()
  assert.deepEqual(f.report(3), { accepted: true })
  assert.equal(f.watch().watch.state, 'received')
  assert.equal(f.watch().watch.sequence, 3)
  assert.deepEqual(states(f), ['received', 'closed'])
})

test('only three attempts fit a watch and expiry commits without closing it', t => {
  const f = fixture(t)
  const { operationId } = f.writeWatch()
  for (const attempt of [1, 2, 3]) {
    const request = claim()
    const expected = leased(operationId, attempt, attempt * 60_000)
    assert.deepEqual(f.lease(request), expected)
    f.time(attempt * 60_000)
    assert.deepEqual(f.lease(start(request, expected)), idle)
    assert.deepEqual(f.lease(request), idle)
    assert.equal(states(f).at(-1), 'expired')
    assert.equal(f.watch().watch.state, 'waiting')
  }
  f.reopen()
  assert.deepEqual(f.lease(claim()), idle)
  assert.deepEqual(f.audit(), [1, 2, 3].flatMap(attempt =>
    ['leased', 'expired'].map(state => [operationId, attempt, state])))
})

for (const [label, probe] of [['before claim', 999], ['between deadline and observed expiry', 65_000]]) {
  for (const observer of ['old start', 'same claim', 'new claim']) {
    test(`${observer} after rollback ${label} permanently blocks replacement across restart`, t => {
      const f = fixture(t)
      const { operationId } = f.writeWatch()
      const request = claim()
      f.time(1_000)
      const expected = leased(operationId, 1, 61_000)
      assert.deepEqual(f.lease(request), expected)
      const staleStart = start(request, expected)
      f.time(70_000)
      assert.deepEqual(f.lease(staleStart), idle)
      assert.equal(f.rows('report_lease_audit').at(-1).recorded_at, iso(70_000))
      f.time(probe)
      f.reopen()
      const command = { 'old start': staleStart, 'same claim': request, 'new claim': claim() }[observer]
      assert.deepEqual(f.lease(command), idle)
      assert.equal(f.rows('report_lease_audit').at(-1).recorded_at, iso(probe))
      assert.deepEqual(states(f), ['checking'])
      f.time(80_000)
      f.reopen()
      assert.deepEqual(f.lease(claim(2)), idle)
      assert.deepEqual(states(f), ['checking'])
      assert.deepEqual(f.audit().map(row => row[2]), ['leased', 'expired', 'checking'])
    })
  }
}

for (const [state, probe, finished] of [['expired', 900_000, 900_000], ['interrupted', -1, 0]]) {
  for (const action of ['claim', 'start']) {
    test(`${action} persists an unleased watch as ${state} before clock recovery and restart`, t => {
      const f = fixture(t)
      const { operationId } = f.writeWatch()
      const request = claim()
      f.time(probe)
      assert.deepEqual(f.lease(action === 'claim' ? request : start(request, leased(operationId))), idle)
      const [watch] = f.rows('report_watch')
      assert.equal(watch.state, state)
      assert.equal(watch.finished_at, iso(finished))
      const audit = f.rows('report_watch_audit')
      assert.deepEqual(audit.map(row => row.state), ['waiting', state])
      assert.equal(audit[1].operation_id, operationId)
      assert.equal(audit[1].actor, 'system')
      assert.equal(audit[1].recorded_at, iso(probe))
      assert.deepEqual(states(f), [])
      f.time(1_000)
      f.reopen()
      assert.deepEqual(f.lease(claim()), idle)
      assert.deepEqual(states(f), [])
      assert.deepEqual(f.audit(), [])
      assert.deepEqual(f.rows('report_watch_audit'), audit)
    })
  }
}

test('lease deadline is capped by the original watch deadline', t => {
  const f = fixture(t)
  const watch = f.writeWatch()
  f.time(899_999)
  const request = claim()
  const expected = leased(watch.operationId, 1, 900_000)
  assert.deepEqual(f.lease(request), expected)
  f.time(900_000)
  assert.deepEqual(f.lease(start(request, expected)), idle)
  assert.equal(f.watch().watch.state, 'expired')
  assert.deepEqual(f.lease(claim()), idle)
})

for (const [label, end, sequence, state] of [
  ['matching report', 59_999, 1, 'received'],
  ['different accepted sequence', 59_999, 2, 'checking'],
  ['matching report at expiry', 60_000, 1, 'checking'],
]) {
  test(`${label} settles a started lease as ${state}`, t => {
    const f = fixture(t)
    const { operationId } = f.writeWatch()
    const request = claim()
    const expected = leased(operationId)
    assert.deepEqual(f.lease(request), expected)
    assert.deepEqual(f.lease(start(request, expected)), { ...expected, state: 'started' })
    f.time(end)
    assert.deepEqual(f.report(sequence), { accepted: true })
    assert.equal(f.watch().watch.state, 'received')
    assert.equal(f.watch().watch.sequence, sequence)
    assert.deepEqual(states(f), [state])
    assert.deepEqual(f.audit().at(-1), [operationId, 1, state])
  })
}

for (const [label, probe] of [['expiry', 61_000], ['clock reversal after start', 1_499]]) {
  test(`${label} commits checking and blocks another start after recovery`, t => {
    const f = fixture(t)
    const { operationId } = f.writeWatch()
    const request = claim()
    f.time(1_000)
    const expected = leased(operationId, 1, 61_000)
    assert.deepEqual(f.lease(request), expected)
    f.time(1_500)
    const startBody = start(request, expected)
    assert.deepEqual(f.lease(startBody), { ...expected, state: 'started' })
    f.time(probe)
    assert.deepEqual(f.lease(startBody), idle)
    assert.deepEqual(states(f), ['checking'])
    assert.equal(f.watch().watch.state, 'waiting')
    f.time(Math.max(probe, 2_000))
    f.reopen()
    assert.deepEqual(f.lease(startBody), idle)
    assert.deepEqual(f.lease(claim(2)), idle)
    assert.deepEqual(f.report(1), { accepted: true })
    assert.deepEqual(states(f), ['checking'])
    assert.deepEqual(f.audit().map(row => row[2]), ['leased', 'started', 'checking'])
  })
}

for (const [phase, probe, settled] of [
  ['leased', 999, 'checking'],
  ['started', 1_499, 'checking'],
  ['leased', 61_000, 'expired'],
]) {
  test(`stale claim settles ${phase} as ${settled} before clock recovery and restart`, t => {
    const f = fixture(t)
    assert.deepEqual(f.report(1), { accepted: true })
    const { operationId } = f.writeWatch()
    const request = claim(2)
    const expected = leased(operationId, 1, 61_000)
    const startBody = start(request, expected)
    f.time(1_000)
    assert.deepEqual(f.lease(request), expected)
    if (phase === 'started') {
      f.time(1_500)
      assert.deepEqual(f.lease(startBody), { ...expected, state: 'started' })
    }
    f.time(probe)
    assert.deepEqual(f.lease(claim(1)), idle)
    assert.deepEqual(states(f), [settled])
    f.time(2_000)
    f.reopen()
    assert.deepEqual(states(f), [settled])
    assert.deepEqual(f.lease(startBody), idle)
    assert.deepEqual(states(f), ['checking'])
    f.time(80_000)
    f.reopen()
    assert.deepEqual(f.lease(claim(2)), idle)
    assert.deepEqual(f.report(2), { accepted: true })
    assert.deepEqual(states(f), ['checking'])
    const history = phase === 'started' ? ['leased', 'started'] : ['leased']
    if (settled === 'expired') history.push('expired')
    assert.deepEqual(f.audit().map(row => row[2]), [...history, 'checking'])
  })
}

test('cancellation closes the old lease and permanently reserves its request ID', t => {
  const f = fixture(t)
  const { operationId } = f.writeWatch()
  const request = claim()
  const expected = leased(operationId)
  assert.deepEqual(f.lease(request), expected)
  f.writeWatch('cancel', operationId)
  assert.deepEqual(states(f), ['closed'])
  const next = f.writeWatch()
  assert.deepEqual(f.lease(start(request, expected)), idle)
  assert.deepEqual(f.lease(request), idle)
  assert.deepEqual(f.lease(claim()), leased(next.operationId))
})

test('movement and return cannot transfer a lease or release its request ID', t => {
  const f = fixture(t)
  const old = f.writeWatch()
  const request = claim()
  const expected = leased(old.operationId)
  assert.deepEqual(f.lease(request), expected)
  const moved = { ...pc, site: 's2' }
  f.reopen(moved)
  const destination = f.writeWatch()
  assert.deepEqual(f.lease(start(request, expected)), idle)
  assert.deepEqual(f.lease(request), idle)
  const destinationRequest = claim()
  assert.deepEqual(f.lease(destinationRequest), leased(destination.operationId))
  f.reopen()
  const returned = f.writeWatch()
  assert.deepEqual(f.lease(start(request, expected)), idle)
  assert.deepEqual(f.lease(request), idle)
  assert.deepEqual(f.lease(destinationRequest), idle)
  assert.deepEqual(f.lease(claim()), leased(returned.operationId))
  const replacement = { ...pc, generation: 2, fingerprint: 'd'.repeat(64) }
  f.reopen(replacement)
  assert.throws(() => f.lease(start(request, expected), replacement.fingerprint), forbidden)
  assert.throws(() => f.lease(claim(1, replacement)), forbidden)
})

test('ignored lease audit rolls back claim, start, watch cancellation and report acceptance', t => {
  const f = fixture(t)
  const { operationId } = f.writeWatch()
  const request = claim()
  const expected = leased(operationId)
  const snapshot = () => ['installation', 'report_watch', 'report_watch_audit',
    'report_lease', 'report_lease_audit'].map(f.rows)
  function rollback(run) {
    const before = snapshot()
    f.inspect.exec(`CREATE TRIGGER ignore_lease_audit BEFORE INSERT ON report_lease_audit
      BEGIN SELECT RAISE(IGNORE); END;`)
    assert.throws(run, error => error instanceof Error && error.status === undefined)
    assert.deepEqual(snapshot(), before)
    f.inspect.exec('DROP TRIGGER ignore_lease_audit')
  }
  rollback(() => f.lease(request))
  assert.deepEqual(f.lease(request), expected)
  const startBody = start(request, expected)
  rollback(() => f.lease(startBody))
  rollback(() => f.writeWatch('cancel', operationId))
  assert.deepEqual(f.lease(startBody), { ...expected, state: 'started' })
  rollback(() => f.report(1))
  assert.deepEqual(f.report(1), { accepted: true })
  assert.equal(f.watch().watch.state, 'received')
  assert.deepEqual(states(f), ['received'])
})

for (const [fault, sql] of [
  ['changes the organization', "UPDATE organization SET id = 'other-org' WHERE singleton = 1"],
  ['deletes certificate usage history',
    'DELETE FROM used_certificate WHERE fingerprint = (SELECT fingerprint FROM installation WHERE id = NEW.id)'],
  ['suspends reporting',
    'UPDATE report_control SET suspended = 1 WHERE id = NEW.id AND generation = NEW.generation'],
  ['changes only the report control revision',
    'UPDATE report_control SET revision = revision + 1 WHERE id = NEW.id AND generation = NEW.generation'],
]) {
  test(`replacement claim rolls back when an AFTER INSERT trigger ${fault}`, t => {
    const f = fixture(t)
    f.inspect.prepare('INSERT INTO report_control (id, generation, suspended, revision) VALUES (?, ?, 0, 1)')
      .run(pc.id, pc.generation)
    const { operationId } = f.writeWatch()
    assert.deepEqual(f.lease(claim()), leased(operationId))
    f.time(60_000)
    const request = claim()
    const snapshot = () => [...leaseSnapshot(f), ...[
      'organization', 'used_certificate', 'report_control', 'report_control_event',
    ].map(f.rows)]
    const before = snapshot()

    f.inspect.exec(`CREATE TRIGGER fault_active_binding AFTER INSERT ON report_lease
      WHEN NEW.attempt = 2 AND NEW.state = 'leased'
      BEGIN ${sql}; END;`)
    try {
      assert.throws(() => f.lease(request), unavailable)
      assert.deepEqual(snapshot(), before)
    } finally {
      f.inspect.exec('DROP TRIGGER fault_active_binding')
    }

    const expected = leased(operationId, 2, 120_000)
    assert.deepEqual(f.lease(request), expected)
    assert.deepEqual(states(f), ['expired', 'leased'])
    assert.deepEqual(f.audit(), [
      [operationId, 1, 'leased'], [operationId, 1, 'expired'], [operationId, 2, 'leased'],
    ])
  })
}

const leaseKey = 'operation_id = NEW.operation_id AND attempt = NEW.attempt'
const leaseFaults = [
  ['deletes the lease', 'lease', `DELETE FROM report_lease WHERE ${leaseKey}`],
  ['changes the lease sequence', 'lease',
    `UPDATE report_lease SET sequence = sequence + 1 WHERE ${leaseKey}`],
  ['deletes the audit row', 'audit', 'DELETE FROM report_lease_audit WHERE ordinal = NEW.ordinal'],
  ['changes the audit timestamp', 'audit',
    `UPDATE report_lease_audit SET recorded_at = '${iso(-1)}' WHERE ordinal = NEW.ordinal`],
  ['inserts an extra audit row', 'audit',
    `INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
      VALUES (NEW.operation_id, NEW.attempt, 'fault-extra', NEW.recorded_at)`],
]

function assertLeaseRollback(f, run, trigger) {
  const snapshot = () => ['installation', 'report_watch', 'report_watch_audit',
    'report_lease', 'report_lease_audit'].map(f.rows)
  const before = snapshot()
  f.inspect.exec(trigger)
  try {
    assert.throws(run, error => error instanceof Error && error.status === undefined)
    assert.deepEqual(snapshot(), before)
  } finally {
    f.inspect.exec('DROP TRIGGER fault_lease_write')
  }
  f.reopen()
  assert.deepEqual(snapshot(), before)
}

for (const [path, attempt, state] of [
  ['claim', 1, 'leased'],
  ['start', 1, 'started'],
  ['cancel', 1, 'closed'],
  ['accept report', 1, 'received'],
  ['expire and claim again', 1, 'expired'],
  ['claim after expiry', 2, 'leased'],
  ['expire after start ACK', 1, 'checking'],
]) {
  for (const [fault, target, sql] of leaseFaults) {
    test(`${path} rolls back when an AFTER trigger ${fault}`, t => {
      const f = fixture(t)
      const { operationId } = f.writeWatch()
      const request = claim()
      const first = leased(operationId, 1, path === 'claim' ? 61_000 : 60_000)
      const startBody = start(request, first)
      const history = []
      if (path !== 'claim') {
        assert.deepEqual(f.lease(request), first)
        history.push([operationId, 1, 'leased'])
      }
      if (state === 'received' || state === 'checking') {
        assert.deepEqual(f.lease(startBody), { ...first, state: 'started' })
        history.push([operationId, 1, 'started'])
      }
      const replacement = claim()
      const replacing = state === 'expired' || attempt === 2
      f.time(replacing || state === 'checking' ? 60_000 : 1_000)

      const run = {
        claim: () => f.lease(request),
        start: () => f.lease(startBody),
        cancel: () => f.writeWatch('cancel', operationId).state,
        'accept report': () => f.report(1),
        'expire and claim again': () => f.lease(replacement),
        'claim after expiry': () => f.lease(replacement),
        'expire after start ACK': () => f.lease(replacement),
      }[path]

      const event = target === 'audit' || state === 'leased' ? 'INSERT' : 'UPDATE'
      const table = target === 'audit' ? 'report_lease_audit' : 'report_lease'
      assertLeaseRollback(f, run, `CREATE TRIGGER fault_lease_write AFTER ${event} ON ${table}
        WHEN NEW.attempt = ${attempt} AND NEW.state = '${state}'
        BEGIN ${sql}; END;`)

      const next = leased(operationId, 2, 120_000)
      const expected = {
        claim: first,
        start: { ...first, state: 'started' },
        cancel: 'cancelled',
        'accept report': { accepted: true },
        'expire and claim again': next,
        'claim after expiry': next,
        'expire after start ACK': idle,
      }[path]
      assert.deepEqual(run(), expected)

      f.reopen()
      assert.deepEqual(states(f), replacing ? ['expired', 'leased'] : [state])
      if (replacing) {
        assert.deepEqual(f.lease(replacement), next)
        history.push([operationId, 1, 'expired'], [operationId, 2, 'leased'])
      } else {
        const replay = state === 'leased' ? first : idle
        assert.deepEqual(f.lease(request), replay)
        history.push([operationId, 1, state])
      }
      if (state === 'started' || state === 'checking') assert.deepEqual(f.lease(startBody), idle)
      if (state === 'checking') assert.deepEqual(f.lease(claim(2)), idle)
      assert.equal(f.watch().watch.state,
        state === 'closed' ? 'cancelled' : state === 'received' ? 'received' : 'waiting')
      if (state === 'received') {
        assert.equal(f.watch().watch.sequence, 1)
        assert.equal(f.rows('installation').find(row => row.id === pc.id).sequence, 1)
      }
      assert.deepEqual(f.audit(), history)
      assert.equal(f.rows('report_lease_audit').at(-1).recorded_at,
        iso(replacing || state === 'checking' ? 60_000 : 1_000))
    })
  }
}
