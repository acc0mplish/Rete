import assert from 'node:assert/strict'
import test from 'node:test'
import { device, fixture, item, observation } from './relay-alerts-fixture.mjs'

for (const [label, trigger] of [
  ['ignored insert', 'BEFORE INSERT ON relay_alert_read_audit BEGIN SELECT RAISE(IGNORE); END'],
  ['failed insert', "AFTER INSERT ON relay_alert_read_audit BEGIN SELECT RAISE(FAIL, 'audit failure'); END"],
]) {
  test(`relay read withholds results and rolls back an ${label}`, t => {
    const target = device(1)
    const f = fixture(t, [target])
    f.submit(target, 1, observation())
    f.expect([item(20, 1)])
    const before = f.audits()

    f.db.exec(`CREATE TRIGGER relay_test_audit ${trigger}`)
    assert.throws(() => f.read())
    assert.deepEqual(f.audits(), before)

    f.db.exec('DROP TRIGGER relay_test_audit')
    f.expect([item(20, 1)])
    assert.equal(f.audits().length, before.length + 1)
  })
}

for (const [label, sequence, optional, trigger] of [
  ['ignored sample insert', 1, observation(),
    'BEFORE INSERT ON relay_observation BEGIN SELECT RAISE(IGNORE); END'],
  ['failed sample insert', 1, observation(),
    "AFTER INSERT ON relay_observation BEGIN SELECT RAISE(FAIL, 'sample failure'); END"],
  ['deleted sample after insert', 1, observation(),
    'AFTER INSERT ON relay_observation BEGIN DELETE FROM relay_observation WHERE binding = NEW.binding; END'],
  ['changed sample after insert', 1, observation(),
    "AFTER INSERT ON relay_observation BEGIN UPDATE relay_observation SET status = 'ok' WHERE binding = NEW.binding; END"],
  ['ignored sample deletion on omission', 2, {},
    'BEFORE DELETE ON relay_observation BEGIN SELECT RAISE(IGNORE); END'],
]) {
  test(`relay report is atomic after ${label}`, t => {
    const target = device(1)
    const f = fixture(t, [target])
    if (sequence === 2) assert.deepEqual(f.submit(target, 1, observation()), { accepted: true })
    const reports = f.reports()
    const samples = f.samples()

    f.db.exec(`CREATE TRIGGER relay_test_write ${trigger}`)
    assert.throws(() => f.submit(target, sequence, optional))
    assert.deepEqual(f.reports(), reports)
    assert.deepEqual(f.samples(), samples)

    f.db.exec('DROP TRIGGER relay_test_write')
    assert.deepEqual(f.submit(target, sequence, optional), { accepted: true })
    f.expect(sequence === 1 ? [item(20, 1)] : [])
    assert.equal(f.samples().length, sequence === 1 ? 1 : 0)
  })
}

for (const [label, sql] of [
  ['sample sequence differs from the latest report', 'UPDATE relay_observation SET sequence = 2'],
  ['sample pool differs from the current assignment', 'UPDATE relay_observation SET pool = 21'],
  ['device is outside its configured site', "UPDATE assignment SET site = 'b'"],
  ['active certificate binding fails verification', 'DELETE FROM used_certificate'],
]) {
  test(`relay read cannot expose a sample when ${label}`, t => {
    const target = device(1)
    const f = fixture(t, [target])
    assert.deepEqual(f.submit(target, 1, observation()), { accepted: true })
    f.expect([item(20, 1)])
    const before = f.audits()
    assert.equal(f.db.prepare(sql).run().changes, 1)
    let result
    try {
      result = f.read()
    } catch {
      assert.deepEqual(f.audits(), before)
      return
    }
    assert.deepEqual(result.items, [])
    assert.deepEqual(f.audits().map(row => row.returned_count), [1, 0])
  })
}
