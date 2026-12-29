import assert from 'node:assert/strict'
import test from 'node:test'
import { admin, device, fixture, observation, start } from './tests/relay-alerts-fixture.mjs'

const unavailable = { status: 503 }
const target = device(1)

function pending(t, status) {
  const f = fixture(t)
  const read = () => f.registry.relayIncidents(admin, new URLSearchParams()).items
  const report = (sequence, value) => f.submit(target, sequence, value ? observation(20, value) : {})
  const rows = table => f.db.prepare(`SELECT * FROM ${table}`).all()
  const snapshot = () => [
    f.reports(), f.samples(), rows('relay_incident'), rows('relay_incident_binding'),
    rows('relay_incident_read_audit'),
  ]
  assert.deepEqual(report(1, 'failed'), { accepted: true })
  t.mock.timers.setTime(start + 1)
  assert.deepEqual(report(2, status), { accepted: true })
  t.mock.timers.setTime(start + 30_001)
  return { db: f.db, restart: f.restart, read, report, snapshot }
}

for (const [state, status] of [['confirming', 'ok'], ['unknown', undefined]]) {
  test(`missing ${state} incident blocks reads, reports and restart`, t => {
    const f = pending(t, status)
    assert.equal(f.read()[0][state], 1)
    assert.equal(f.db.prepare('DELETE FROM relay_incident').run().changes, 1)
    const before = f.snapshot()
    assert.throws(f.read, unavailable)
    for (const value of ['ok', undefined, 'failed']) {
      assert.throws(() => f.report(3, value), unavailable)
    }
    assert.throws(() => f.restart(), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('changing a valid confirmation timestamp cannot shorten the recovery window', t => {
  const f = pending(t, 'ok')
  f.db.exec('UPDATE relay_incident SET first_ok_at = last_failure_at')
  assert.throws(f.read, unavailable)
  assert.throws(() => f.report(3, 'ok'), unavailable)
  assert.throws(() => f.restart(), unavailable)
})

test('recovery clears both records atomically and survives restart and omission', t => {
  const f = pending(t, 'ok')
  f.db.exec(`CREATE TRIGGER ignore_clear BEFORE UPDATE ON relay_incident_binding
    WHEN NEW.expected_incident IS NULL BEGIN SELECT RAISE(IGNORE); END`)
  const before = f.snapshot()
  assert.throws(() => f.report(3, 'ok'), unavailable)
  assert.deepEqual(f.snapshot(), before)
  f.db.exec('DROP TRIGGER ignore_clear')
  assert.deepEqual(f.report(3, 'ok'), { accepted: true })
  assert.equal(f.db.prepare('SELECT expected_incident FROM relay_incident_binding').get().expected_incident, null)
  f.restart()
  assert.deepEqual(f.read(), [])
  assert.deepEqual(f.report(4), { accepted: true })
  assert.deepEqual(f.read(), [])
})

test('pool reassignment rolls back when binding cleanup is ignored', t => {
  const f = pending(t)
  const before = f.snapshot()
  f.db.exec('CREATE TRIGGER keep_binding BEFORE DELETE ON relay_incident_binding BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => f.restart([device(1, 7)]), unavailable)
  assert.deepEqual(f.snapshot(), before)
  f.db.exec('DROP TRIGGER keep_binding')
  f.restart([device(1, 7)])
  assert.deepEqual(f.read(), [])
})
