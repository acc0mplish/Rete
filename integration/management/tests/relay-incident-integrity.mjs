import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'
import { actorHash } from '../registry/receipts.mjs'
import { admin, device, fixture, iso, observation, start, viewer } from './relay-alerts-fixture.mjs'

export const unavailable = { status: 503 }

export function incident(pool, counts, lastFailure = 0) {
  return {
    pool, affected: Object.values(counts).reduce((sum, count) => sum + count, 0),
    failed: 0, confirming: 0, unknown: 0, outage: 0, suspended: 0, ...counts,
    lastFailureAt: iso(start + lastFailure),
  }
}

export function incidentFixture(t, devices = [device(1)]) {
  const f = fixture(t, devices)
  const read = (member = admin, params = new URLSearchParams()) => f.registry.relayIncidents(member, params)
  const rows = sql => f.db.prepare(sql).all().map(row => ({ ...row }))
  const pending = () => rows('SELECT * FROM relay_incident ORDER BY binding')
  const audits = () => rows(`
    SELECT organization_id, actor_hash, recorded_at, returned_count
    FROM relay_incident_read_audit ORDER BY rowid
  `)
  return {
    db: f.db, binding: f.binding, control: f.control, restart: f.restart, submit: f.submit,
    samples: f.samples, read, pending, audits, expectAlerts: f.expect,
    at: offset => t.mock.timers.setTime(start + offset),
    open(overrides) {
      const { file } = f.db.prepare('PRAGMA database_list').get()
      const registry = createRegistry({
        db: file, devices, members: [admin, viewer], organization: { id: 'org', label: 'Fleet' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        ...overrides,
      })
      t.after(() => registry.close())
      return registry
    },
    report(target, sequence, status) {
      const optional = status === undefined ? {} : observation(target.relayPool, status)
      assert.deepEqual(f.submit(target, sequence, optional), { accepted: true })
    },
    expect(items, registry = f.registry) {
      const result = registry.relayIncidents(admin, new URLSearchParams())
      assert.deepEqual(result, {
        scopeRevision: registry.me(admin).scopeRevision, asOf: iso(Date.now()), items,
      })
    },
    setOutage(active) {
      const { changes } = f.db.prepare(`
        UPDATE site_review_outage SET active = ?, generation = ? WHERE site = 'a'
      `).run(active, randomUUID())
      assert.equal(changes, 1)
    },
    snapshot: () => [f.reports(), f.samples(), pending()],
  }
}

function audit(returned_count) {
  return { organization_id: 'org', actor_hash: actorHash(admin), recorded_at: iso(Date.now()), returned_count }
}

test('relay incident reads require configured admin and empty query, and audit exact group counts', t => {
  const devices = [device(1), device(2), device(3, 1, 'b')]
  const f = incidentFixture(t, devices)
  assert.throws(() => f.read(null), { status: 401 })
  for (const member of [viewer, { ...viewer, role: 'admin' }, { ...admin, subject: 'other' }]) {
    assert.throws(() => f.read(member), { status: 403 })
  }
  for (const params of [null, new URLSearchParams('site=a'), new URLSearchParams('scopeRevision=current')]) {
    assert.throws(() => f.read(admin, params), { status: 400 })
  }
  assert.deepEqual(f.audits(), [])
  f.expect([])
  for (const target of devices) f.report(target, 1, 'failed')
  f.expect([incident(1, { failed: 1 }), incident(20, { failed: 2 })])
  assert.deepEqual(f.audits(), [audit(0), audit(2)])
})

for (const [label, trigger] of [
  ['ignored insert', 'BEFORE INSERT ON relay_incident_read_audit BEGIN SELECT RAISE(IGNORE); END'],
  ['failed insert', "AFTER INSERT ON relay_incident_read_audit BEGIN SELECT RAISE(FAIL, 'audit failure'); END"],
  ['changed count', 'AFTER INSERT ON relay_incident_read_audit BEGIN UPDATE relay_incident_read_audit SET returned_count = 0 WHERE rowid = NEW.rowid; END'],
]) {
  test(`relay incident audit rolls back after ${label}`, t => {
    const f = incidentFixture(t)
    f.report(device(1), 1, 'failed')
    f.expect([incident(20, { failed: 1 })])
    const before = f.audits()
    f.db.exec(`CREATE TRIGGER bad_incident_audit ${trigger}`)
    assert.throws(() => f.read(), unavailable)
    assert.deepEqual(f.audits(), before)
    f.db.exec('DROP TRIGGER bad_incident_audit')
    f.expect([incident(20, { failed: 1 })])
    assert.deepEqual(f.audits(), [...before, audit(1)])
  })
}

for (const [label, sequence, status, trigger] of [
  ['ignored insert', 1, 'failed', 'BEFORE INSERT ON relay_incident BEGIN SELECT RAISE(IGNORE); END'],
  ['failed insert', 1, 'failed', "AFTER INSERT ON relay_incident BEGIN SELECT RAISE(FAIL, 'incident failure'); END"],
  ['changed sequence', 1, 'failed', 'AFTER INSERT ON relay_incident BEGIN UPDATE relay_incident SET sequence = NEW.sequence + 1 WHERE binding = NEW.binding; END'],
  ['ignored recovery delete', 3, 'ok', 'BEFORE DELETE ON relay_incident BEGIN SELECT RAISE(IGNORE); END'],
]) {
  test(`relay incident report rolls back after ${label}`, t => {
    const target = device(1)
    const f = incidentFixture(t)
    if (sequence === 3) {
      f.report(target, 1, 'failed')
      f.at(1)
      f.report(target, 2, 'ok')
      f.at(30_001)
    }
    const before = f.snapshot()
    f.db.exec(`CREATE TRIGGER bad_incident_write ${trigger}`)
    assert.throws(() => f.submit(target, sequence, observation(20, status)))
    assert.deepEqual(f.snapshot(), before)
    f.db.exec('DROP TRIGGER bad_incident_write')
    f.report(target, sequence, status)
    f.expect(sequence === 1 ? [incident(20, { failed: 1 })] : [])
  })
}

for (const [label, corrupt] of [
  ['forged confirmation', "UPDATE relay_incident SET state = 'confirming', first_ok_at = received_at"],
  ['missing incident', 'DELETE FROM relay_incident'],
]) {
  test(`${label} blocks reads and the first ok after 31 seconds`, t => {
    const target = device(1)
    const f = incidentFixture(t)
    f.report(target, 1, 'failed')
    f.db.exec(corrupt)
    f.at(31_000)
    const before = f.snapshot()
    assert.throws(() => f.read(), unavailable)
    assert.deepEqual(f.audits(), [])
    assert.throws(() => f.submit(target, 2, observation(21, 'ok')), { status: 400 })
    assert.throws(() => f.submit(target, 2, observation(20, 'ok')), unavailable)
    assert.deepEqual(f.snapshot(), before)
  })
}

test('configured and persisted outages independently block normal recovery', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  f.setOutage(1)
  f.report(target, 2, 'ok')
  f.at(30_000)
  f.report(target, 3, 'ok')
  f.expect([incident(20, { outage: 1 })])

  const configured = f.open({ collectionOutages: [{ site: 'a', lastConfirmedAt: null }] })
  f.setOutage(0)
  f.expect([incident(20, { outage: 1 })], configured)
  for (const sequence of [4, 5]) {
    f.at(sequence * 30_000)
    assert.deepEqual(configured.report(target.fingerprint, {
      id: target.id, generation: target.generation, sequence, os: 'linux', version: '1.0.0',
      ...observation(20, 'ok'),
    }), { accepted: true })
  }
  f.expect([incident(20, { outage: 1 })], configured)
})

test('stale pool configuration blocks incident reads and writes on an older registry', t => {
  const target = device(1)
  const f = incidentFixture(t)
  f.report(target, 1, 'failed')
  const current = f.open({ devices: [{ ...target, relayPool: 7 }] })
  const before = f.snapshot()
  assert.throws(() => f.read(), unavailable)
  assert.throws(() => f.submit(target, 2, observation()), unavailable)
  assert.deepEqual(f.snapshot(), before)
  assert.deepEqual(f.audits(), [])
  f.expect([], current)
})

test('initialization carries forward a valid legacy failure sample', t => {
  const f = incidentFixture(t)
  f.report(device(1), 1, 'failed')
  const before = f.samples()
  f.db.exec('DROP TABLE relay_incident')
  f.restart()
  f.expect([incident(20, { failed: 1 })])
  assert.deepEqual(f.samples(), before)
})

for (const [field, value] of [['pool', 21], ['sequence', 2]]) {
  test(`incident read fails closed when stored ${field} differs from the current installation`, t => {
    const f = incidentFixture(t)
    f.report(device(1), 1, 'failed')
    assert.equal(f.db.prepare(`UPDATE relay_incident SET ${field} = ?`).run(value).changes, 1)
    assert.throws(() => f.read(), unavailable)
    assert.deepEqual(f.audits(), [])
  })
}
