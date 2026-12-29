import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['s1'] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-watch-attempts-'))
  const db = join(directory, 'registry.db')
  const registry = createRegistry({
    db, devices: [pc], members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }],
  })
  const inspect = new DatabaseSync(db)
  t.after(() => {
    inspect.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const read = () => registry.reportWatch(admin, pc.id)
  const lease = body => registry.reportLease(pc.fingerprint, body)
  return {
    inspect, read,
    attempts: (member = admin, id = pc.id) => registry.reportWatch(member, id, undefined, true),
    time: offset => t.mock.timers.setTime(epoch + offset),
    command: (action = 'start', operationId = randomUUID()) =>
      registry.reportWatch(admin, pc.id, { action, operationId, revision: read().revision }),
    claim(sequence = 1) {
      const body = { action: 'claim', id: pc.id, generation: pc.generation, requestId: randomUUID(), sequence }
      const result = lease(body)
      return { result, start: () => lease({ ...body, action: 'start',
        operationId: result.operationId, attempt: result.attempt }) }
    },
    report: sequence => registry.report(pc.fingerprint, {
      id: pc.id, generation: pc.generation, sequence, os: 'linux', version: '1.0.0',
    }),
    snapshot: () => ['report_watch', 'report_watch_audit', 'report_lease', 'report_lease_audit']
      .map(table => {
        const rows = inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`)
        rows.setReadBigInts(true)
        return rows.all()
      }),
  }
}

test('selection is admin-only and projects only the latest watch with exact public fields', t => {
  const f = fixture(t)
  assert.deepEqual(f.attempts(), { ...f.read(), attempts: [], asOf: iso(0) })
  assert.throws(() => f.attempts(viewer), { status: 403 })
  assert.throws(() => f.attempts(admin, 'missing'), { status: 404 })
  const { watch } = f.command()
  assert.deepEqual(f.attempts().attempts, [])
  f.claim(3)
  const before = f.snapshot()
  assert.deepEqual(f.attempts(), { ...f.read(), asOf: iso(0), attempts: [
    { attempt: 1, state: 'leased', sequence: 3, claimedAt: iso(0), startedAt: null, expiresAt: iso(60_000) },
  ] })
  assert.deepEqual(f.snapshot(), before)
  assert.equal(Object.hasOwn(f.command('cancel', watch.operationId), 'attempts'), false)
  assert.equal(f.attempts().attempts[0].state, 'closed')
  f.command()
  assert.deepEqual(f.attempts().attempts, [])
})

for (const [started, state] of [[false, 'expired'], [true, 'checking']]) {
  test(`read settles ${state} before simultaneous watch expiry and leaves terminal rows alone`, t => {
    const f = fixture(t)
    f.command()
    f.time(870_000)
    const claim = f.claim()
    if (started) assert.equal(claim.start().state, 'started')
    f.time(900_000)
    const view = f.attempts()
    assert.equal(view.watch.state, 'expired')
    assert.equal(view.asOf, iso(900_000))
    assert.deepEqual(view.attempts, [
      { attempt: 1, state, sequence: 1, claimedAt: iso(870_000),
        startedAt: started ? iso(870_000) : null, expiresAt: iso(900_000) },
    ])
    const after = f.snapshot()
    assert.equal(after[1].at(-1).recorded_at, view.asOf)
    assert.equal(after[3].at(-1).recorded_at, view.asOf)
    f.time(860_000)
    assert.deepEqual(f.attempts().attempts, view.attempts)
    assert.deepEqual(f.snapshot(), after)
  })
}

for (const [label, probe] of [['before claim', 999], ['before observed expiry', 65_000], ['missing expiry audit', 80_000]]) {
  test(`read records checking for ${label} and prevents reissue`, t => {
    const f = fixture(t)
    f.command()
    f.time(1_000)
    f.claim()
    if (probe >= 65_000) {
      f.time(70_000)
      assert.equal(f.attempts().attempts[0].state, 'expired')
      if (probe === 80_000) f.inspect.exec("DELETE FROM report_lease_audit WHERE state = 'expired'")
    }
    f.time(probe)
    const view = f.attempts()
    assert.equal(view.asOf, iso(probe))
    assert.equal(view.attempts[0].state, 'checking')
    assert.equal(view.attempts[0].startedAt, null)
    f.time(85_000)
    assert.deepEqual(f.claim(2).result, { state: 'idle' })
  })
}

for (const [sequence, state] of [[2, 'received'], [3, 'checking']]) {
  test(`read distinguishes a received watch from a ${state} attempt`, t => {
    const f = fixture(t)
    f.command()
    f.claim(4)
    f.time(60_000)
    assert.equal(f.attempts().attempts[0].state, 'expired')
    assert.equal(f.claim(2).start().state, 'started')
    f.time(61_000)
    assert.deepEqual(f.report(sequence), { accepted: true })
    const view = f.attempts()
    assert.equal(view.watch.state, 'received')
    assert.equal(view.watch.sequence, sequence)
    assert.deepEqual(view.attempts.map(row => [row.attempt, row.sequence, row.state]),
      [[1, 4, 'expired'], [2, 2, state]])
  })
}

test('waiting watch with a stale positive baseline fails before lease settlement', t => {
  const f = fixture(t)
  f.report(2)
  f.command()
  assert.equal(f.claim(3).result.state, 'leased')
  f.inspect.exec('UPDATE report_watch SET baseline_sequence = 1')
  f.time(60_000)
  const before = f.snapshot()
  assert.throws(f.attempts, { status: 503, code: 'unavailable' })
  assert.deepEqual(f.snapshot(), before)
})

test('overlapping claims fail before settlement even with a valid second lease duration', t => {
  const f = fixture(t)
  f.command()
  f.claim()
  f.time(60_000)
  assert.equal(f.claim().result.attempt, 2)
  f.inspect.prepare('UPDATE report_lease SET claimed_at = ?, expires_at = ? WHERE attempt = 2')
    .run(iso(59_999), iso(119_999))
  f.time(900_000)
  const before = f.snapshot()
  assert.throws(f.attempts, { status: 503, code: 'unavailable' })
  assert.deepEqual(f.snapshot(), before)
})

for (const duration of [899_999, 900_001]) {
  test(`invalid ${duration}ms watch fails before settlement`, t => {
    const f = fixture(t)
    f.command()
    if (duration > 900_000) f.claim()
    f.inspect.prepare('UPDATE report_watch SET expires_at = ?').run(iso(duration))
    f.time(duration)
    const before = f.snapshot()
    assert.throws(f.attempts, { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const corrupt of [
  "binding = 'other'", "id = 'other'", 'generation = 2', 'attempt = 3', 'sequence = 0',
  "request_id = 'bad'",
  'sequence = 9007199254740993', "claimed_at = 'bad'", "started_at = '2026-05-01T12:00:00.000Z'", "state = 'received'",
]) {
  test(`invalid stored attempt (${corrupt}) fails the whole read without settling it`, t => {
    const f = fixture(t)
    f.command()
    f.claim()
    f.inspect.exec(`UPDATE report_lease SET ${corrupt}`)
    f.time(900_000)
    const before = f.snapshot()
    assert.throws(f.attempts, { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [verb, table] of [
  ['UPDATE', 'report_lease'], ['INSERT', 'report_lease_audit'],
  ['UPDATE', 'report_watch'], ['INSERT', 'report_watch_audit'],
]) {
  test(`ignored ${verb} on ${table} rolls back both settlements`, t => {
    const f = fixture(t)
    f.command()
    f.claim()
    f.time(900_000)
    const before = f.snapshot()
    f.inspect.exec(`CREATE TRIGGER ignored_write BEFORE ${verb} ON ${table}
      BEGIN SELECT RAISE(IGNORE); END`)
    assert.throws(f.attempts, /Report write did not affect one row/)
    assert.deepEqual(f.snapshot(), before)
    f.inspect.exec('DROP TRIGGER ignored_write')
    assert.equal(f.attempts().attempts[0].state, 'expired')
  })
}

for (const corrupt of [
  "operation_id = 'bad'", "state = 'unknown', finished_at = started_at",
  'baseline_sequence = -1', 'baseline_sequence = 3',
  'finished_at = started_at', 'sequence = 2',
  "state = 'expired'", "state = 'expired', finished_at = started_at",
  "state = 'expired', finished_at = expires_at, sequence = 3",
  "state = 'cancelled', finished_at = expires_at",
  "state = 'interrupted', finished_at = '2026-05-01T11:59:59.999Z'",
  "state = 'interrupted', finished_at = started_at, sequence = 3",
  "state = 'received', finished_at = started_at",
  "state = 'received', finished_at = started_at, sequence = 3",
]) {
  test(`invalid watch without attempts (${corrupt}) fails before settlement`, t => {
    const f = fixture(t)
    f.report(2)
    f.command()
    f.inspect.exec(`PRAGMA ignore_check_constraints = ON; UPDATE report_watch SET ${corrupt}`)
    f.time(900_000)
    const before = f.snapshot()
    assert.throws(f.attempts, { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const corrupt of ['sequence = 1', 'sequence = 2', 'sequence = 5',
  'finished_at = NULL', "finished_at = 'bad'", 'finished_at = expires_at']) {
  test(`invalid received watch (${corrupt}) fails with a checking attempt`, t => {
    const f = fixture(t)
    f.report(2)
    f.command()
    f.claim(3).start()
    f.report(4)
    assert.equal(f.attempts().attempts[0].state, 'checking')
    f.inspect.exec(`UPDATE report_watch SET ${corrupt}`)
    const before = f.snapshot()
    assert.throws(f.attempts, { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
  })
}

test('clock reversal preserves interrupted watch finishing at start before its claim', t => {
  const f = fixture(t)
  f.time(100)
  f.command()
  f.time(200)
  f.claim()
  f.time(0)
  const view = f.attempts()
  assert.equal(view.watch.state, 'interrupted')
  assert.equal(view.watch.finishedAt, iso(100))
  assert.deepEqual(f.attempts(), view)
})

for (const [label, sql, ...parameters] of [
  ['missing start', "DELETE FROM report_watch_audit WHERE state = 'waiting'"],
  ['duplicate start', `INSERT INTO report_watch_audit
    (id, generation, binding, operation_id, actor, state, recorded_at, sequence)
    SELECT id, generation, binding, operation_id, actor, state, recorded_at, sequence
    FROM report_watch_audit WHERE state = 'waiting'`],
  ['changed start actor', "UPDATE report_watch_audit SET actor = 'system' WHERE state = 'waiting'"],
  ['changed start id', "UPDATE report_watch_audit SET id = 'other' WHERE state = 'waiting'"],
  ['changed start generation', "UPDATE report_watch_audit SET generation = 2 WHERE state = 'waiting'"],
  ['changed start binding', "UPDATE report_watch_audit SET binding = 'other' WHERE state = 'waiting'"],
  ['changed start time', "UPDATE report_watch_audit SET recorded_at = ? WHERE state = 'waiting'", iso(1)],
]) {
  test(`waiting watch rejects ${label} audit before settling`, t => {
    const f = fixture(t)
    f.command()
    assert.equal(f.claim().result.state, 'leased')
    assert.equal(f.inspect.prepare(sql).run(...parameters).changes, 1)
    f.time(900_000)
    const before = f.snapshot()
    assert.throws(f.attempts, { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [label, sql, ...parameters] of [
  ['missing receipt', "DELETE FROM report_watch_audit WHERE state = 'received'"],
  ['duplicate receipt', `INSERT INTO report_watch_audit
    (id, generation, binding, operation_id, actor, state, recorded_at, sequence)
    SELECT id, generation, binding, operation_id, actor, state, recorded_at, sequence
    FROM report_watch_audit WHERE state = 'received'`],
  ['changed receipt actor', "UPDATE report_watch_audit SET actor = 'other' WHERE state = 'received'"],
  ['changed receipt state', "UPDATE report_watch_audit SET state = 'cancelled' WHERE state = 'received'"],
  ['changed receipt sequence', "UPDATE report_watch_audit SET sequence = 2 WHERE state = 'received'"],
  ['changed receipt time', "UPDATE report_watch_audit SET recorded_at = ? WHERE state = 'received'", iso(11)],
  ['receipt before start', "UPDATE report_watch_audit SET ordinal = 0 WHERE state = 'received'"],
]) {
  test(`received watch rejects ${label} audit`, t => {
    const f = fixture(t)
    f.command()
    assert.equal(f.claim().start().state, 'started')
    f.time(10)
    assert.deepEqual(f.report(1), { accepted: true })
    assert.equal(f.attempts().watch.state, 'received')
    assert.equal(f.inspect.prepare(sql).run(...parameters).changes, 1)
    const before = f.snapshot()
    assert.throws(f.attempts, { status: 503, code: 'unavailable' })
    assert.deepEqual(f.snapshot(), before)
  })
}

test('stored delayed expiry keeps deadline as finish time and accepts later audit time', t => {
  const f = fixture(t)
  f.command()
  assert.equal(f.claim().result.state, 'leased')
  f.time(901_000)
  const settled = f.attempts()
  assert.equal(settled.watch.state, 'expired')
  assert.equal(settled.watch.finishedAt, iso(900_000))
  assert.equal(f.snapshot()[1].at(-1).recorded_at, iso(901_000))
  const before = f.snapshot()
  assert.deepEqual(f.attempts(), settled)
  assert.deepEqual(f.snapshot(), before)
})

function rejectDamagedAudit(f, operationId, damage) {
  const original = f.snapshot()
  damage()
  const damaged = f.snapshot()
  assert.deepEqual(damaged.slice(0, 3), original.slice(0, 3))
  assert.notDeepEqual(damaged[3], original[3])
  assert.throws(f.attempts, { status: 503, code: 'unavailable' })
  assert.deepEqual(f.snapshot(), damaged)

  f.inspect.prepare('DELETE FROM report_lease_audit WHERE operation_id = ?').run(operationId)
  const restore = f.inspect.prepare(`
    INSERT INTO report_lease_audit (ordinal, operation_id, attempt, state, recorded_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  for (const row of original[3]) {
    if (row.operation_id === operationId) {
      restore.run(row.ordinal, row.operation_id, row.attempt, row.state, row.recorded_at)
    }
  }
  assert.deepEqual(f.snapshot(), original)
}

const damagedAuditCases = [
  ['missing claim audit', "DELETE FROM report_lease_audit WHERE state = 'leased'"],
  ['missing start audit', "DELETE FROM report_lease_audit WHERE state = 'started'"],
  ['changed claim time', "UPDATE report_lease_audit SET recorded_at = ? WHERE state = 'leased'", iso(1)],
  ['changed start time', "UPDATE report_lease_audit SET recorded_at = ? WHERE state = 'started'", iso(11)],
  ['orphan audit', `INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
    SELECT operation_id, 2, state, recorded_at FROM report_lease_audit WHERE state = 'leased'`],
  ['duplicate claim audit', `INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
    SELECT operation_id, attempt, state, recorded_at FROM report_lease_audit WHERE state = 'leased'`],
  ['start audit before claim audit', "UPDATE report_lease_audit SET ordinal = 0 WHERE state = 'started'"],
]

for (const state of ['started', 'received']) {
  const cases = state === 'received' ? [...damagedAuditCases, [
    'changed receipt time', "UPDATE report_lease_audit SET recorded_at = ? WHERE state = 'received'", iso(21),
  ]] : damagedAuditCases
  for (const [label, sql, ...params] of cases) {
    test(`${state} attempt rejects ${label} and reads after audit repair`, t => {
      const f = fixture(t)
      const { watch } = f.command()
      const claim = f.claim()
      f.time(10)
      assert.equal(claim.start().state, 'started')
      f.time(20)
      if (state === 'received') assert.deepEqual(f.report(1), { accepted: true })
      const view = f.attempts()
      assert.equal(view.attempts[0].state, state)
      rejectDamagedAudit(f, watch.operationId, () => f.inspect.prepare(sql).run(...params))
      assert.deepEqual(f.attempts(), view)
    })
  }
}

test('watch without attempts rejects an orphan audit', t => {
  const f = fixture(t)
  const { watch } = f.command()
  const view = f.attempts()
  assert.deepEqual(view.attempts, [])
  rejectDamagedAudit(f, watch.operationId, () => f.inspect.prepare(`
    INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at)
    VALUES (?, 1, 'leased', ?)
  `).run(watch.operationId, iso(0)))
  assert.deepEqual(f.attempts(), view)
})

test('missing earlier claim audit rolls back expiry settlement', t => {
  const f = fixture(t)
  const { watch } = f.command()
  assert.equal(f.claim().result.state, 'leased')
  f.time(870_000)
  assert.equal(f.claim().result.attempt, 2)
  assert.deepEqual(f.attempts().attempts.map(row => row.state), ['expired', 'leased'])
  f.time(900_000)
  rejectDamagedAudit(f, watch.operationId, () => f.inspect.prepare(`
    DELETE FROM report_lease_audit WHERE operation_id = ? AND attempt = 1 AND state = 'leased'
  `).run(watch.operationId))
  const view = f.attempts()
  assert.equal(view.watch.state, 'expired')
  assert.deepEqual(view.attempts.map(row => row.state), ['expired', 'expired'])
})

test('previous expiry audit can equal the next claim time but cannot follow it', t => {
  const f = fixture(t)
  const { watch } = f.command()
  assert.equal(f.claim().result.state, 'leased')
  f.time(60_000)
  assert.equal(f.claim().result.attempt, 2)
  f.time(60_001)
  const expiry = f.inspect.prepare(`
    SELECT recorded_at FROM report_lease_audit
    WHERE operation_id = ? AND attempt = 1 AND state = 'expired'
  `)
  const view = f.attempts()
  assert.deepEqual(view.attempts.map(row => row.state), ['expired', 'leased'])
  assert.equal(expiry.get(watch.operationId).recorded_at, view.attempts[1].claimedAt)
  rejectDamagedAudit(f, watch.operationId, () => f.inspect.prepare(`
    UPDATE report_lease_audit SET recorded_at = ?
    WHERE operation_id = ? AND attempt = 1 AND state = 'expired'
  `).run(iso(60_001), watch.operationId))
  assert.deepEqual(f.attempts(), view)
})
