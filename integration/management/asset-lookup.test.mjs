import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const time = '2026-01-01T00:00:00.000Z'
const site = ' 서울 + 연구 & 개발 '
const admin = { id: 'admin', role: 'admin', label: 'Operator', issuer: 'fixture-issuer', subject: 'principal-a', sites: ['s1'] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'principal-v' }
const sites = ['s1', site].map(id => ({ id, label: 'Site' }))
const planned = { id: 'Asset_1', name: 'Shared name', site }
const device = { ...planned, generation: 1, fingerprint: 'a'.repeat(64) }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-asset-lookup-'))
  const path = join(directory, 'fleet.sqlite')
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  return {
    db,
    run(inspect, overrides = {}) {
      const registry = createRegistry({
        db: path, devices: [], plannedAssets: [], sites, members: [admin, viewer],
        organization: { id: 'org', label: 'Organization' },
        ...overrides,
      })
      try {
        inspect(registry)
      } finally {
        registry.close()
      }
    },
  }
}

const lookup = (registry, id = device.id, member = admin) =>
  registry.assetLookup(member, new URLSearchParams({ device: id }))

const auditRows = db => db.prepare('SELECT * FROM asset_lookup_audit ORDER BY rowid')
  .all().map(row => ({ ...row }))

const auditRecord = returned_count => ({
  organization_id: 'org', actor_hash: actorHash(admin), recorded_at: time, returned_count,
})

function expectRecord(registry, record, id = device.id) {
  assert.deepEqual(lookup(registry, id), {
    scopeRevision: registry.me(admin).scopeRevision, asOf: time, id, record,
  })
}

function active(device, event, overrides = {}) {
  return {
    kind: 'active', siteId: device.site, name: device.name, generation: device.generation,
    lastReportAt: null, suspended: false, collectionOutage: false,
    event, recordedAt: time, ...overrides,
  }
}

test('asset lookup projects the current registration lifecycle without changing stored state', t => {
  const { db, run } = fixture(t)
  const sameName = { ...planned, id: 'Asset_2', site: 's1' }
  run(registry => {
    expectRecord(registry, { kind: 'planned', siteId: site, name: planned.name })
    expectRecord(registry, { kind: 'planned', siteId: 's1', name: planned.name }, sameName.id)
    expectRecord(registry, null, 'asset_1')
    assert.equal(registry.list(admin, new URLSearchParams()).total, 0)
  }, { plannedAssets: [planned, sameName] })

  const outage = { collectionOutages: [{ site, lastConfirmedAt: null }] }
  run(registry => {
    const snapshot = () => ['installation', 'assignment', 'enrollment_event', 'used_certificate',
      'report_control', 'report_control_event'].map(table => db.prepare(`SELECT * FROM ${table}`).all())
    const record = active(device, 'registered', { collectionOutage: true })
    const before = snapshot()
    expectRecord(registry, record)
    expectRecord(registry, null, 'missing')
    assert.deepEqual(snapshot(), before)

    const suspend = () => registry.controlReport(admin, device.id, {
      action: 'suspend', revision: registry.detail(admin, device.id).device.reportControl.revision,
    })
    registry.report(device.fingerprint, { id: device.id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0' })
    expectRecord(registry, { ...record, lastReportAt: time })
    suspend()
    const reported = snapshot()
    expectRecord(registry, { ...record, lastReportAt: time, suspended: true })
    assert.deepEqual(snapshot(), reported)
  }, { devices: [device], ...outage })

  const moved = { ...device, site: 's1', name: 'Current approved name' }
  run(registry => {
    expectRecord(registry, active(moved, 'moved', { suspended: true }))
  }, { devices: [moved] })

  const replaced = { ...moved, generation: 2, fingerprint: 'b'.repeat(64) }
  run(registry => expectRecord(registry, active(replaced, 'replaced')), { devices: [replaced] })
  run(registry => expectRecord(registry, { kind: 'retired', siteId: 's1', generation: 2, retiredAt: time }))
  run(registry => expectRecord(registry, null), { sites: sites.slice(1) })

  const restored = { ...replaced, site, generation: 3, fingerprint: 'c'.repeat(64) }
  run(registry => expectRecord(registry, active(restored, 'reactivated')), { devices: [restored] })
  assert.deepEqual(auditRows(db), [1, 1, 0, 1, 0, 1, 1, 1, 1, 1, 0, 1].map(auditRecord))
})

test('asset lookup rejects inconsistent current bindings and uses event sequence before site or time', t => {
  const { db, run } = fixture(t)
  run(registry => {
    const before = auditRows(db).length
    db.exec("UPDATE installation SET fingerprint = 'wrong'")
    expectRecord(registry, null)
    db.prepare('UPDATE installation SET fingerprint = ?').run(device.fingerprint)
    db.exec("UPDATE assignment SET site = 's1'")
    expectRecord(registry, null)
    db.prepare('UPDATE assignment SET site = ?').run(site)
    db.exec('UPDATE assignment SET generation = 2')
    expectRecord(registry, null)
    db.exec('UPDATE assignment SET generation = 1')
    const insert = db.prepare(`
      INSERT INTO enrollment_event (id, kind, generation, site, recorded_at) VALUES (?, ?, ?, ?, ?)
    `)
    const early = '2020-01-01T00:00:00.000Z'
    insert.run(device.id, 'moved', 1, site, early)
    expectRecord(registry, active(device, 'moved', { recordedAt: early }))
    insert.run(device.id, 'moved', 1, 'removed', early)
    expectRecord(registry, null)
    insert.run(device.id, 'replaced', 2, site, early)
    expectRecord(registry, null)
    insert.run(device.id, 'retired', 1, site, early)
    expectRecord(registry, null)
    db.exec('UPDATE installation SET active = 0; DELETE FROM assignment')
    expectRecord(registry, null)
    assert.deepEqual(auditRows(db).slice(before).map(row => row.returned_count), [0, 0, 0, 1, 0, 0, 0, 0])
  }, { devices: [device] })
})

test('asset lookup requires all planned bindings absent and rejects a retired assignment', t => {
  const { db, run } = fixture(t)
  const insertAssignment = () => db.prepare(
    'INSERT INTO assignment (id, site, generation, binding) VALUES (?, ?, 1, ?)',
  ).run(device.id, site, 'fixture-binding')
  run(registry => {
    insertAssignment()
    expectRecord(registry, null)
    db.exec('DELETE FROM assignment')
    db.prepare(`
      INSERT INTO enrollment_event (id, kind, generation, site, recorded_at) VALUES (?, 'registered', 1, ?, ?)
    `).run(device.id, site, time)
    expectRecord(registry, null)
    db.exec('DELETE FROM enrollment_event')
    db.prepare('INSERT INTO installation (id, generation, fingerprint, active) VALUES (?, 1, ?, 0)')
      .run(device.id, device.fingerprint)
    expectRecord(registry, null)
    db.exec('DELETE FROM installation')
    expectRecord(registry, { kind: 'planned', siteId: site, name: planned.name })
  }, { plannedAssets: [planned] })

  run(() => {}, { devices: [device] })
  run(registry => {
    insertAssignment()
    expectRecord(registry, null)
    db.exec('DELETE FROM assignment')
    expectRecord(registry, { kind: 'retired', siteId: site, generation: 1, retiredAt: time })
    db.exec("UPDATE enrollment_event SET generation = 2 WHERE kind = 'retired'")
    expectRecord(registry, null)
  })
  assert.deepEqual(auditRows(db).map(row => row.returned_count), [0, 0, 0, 1, 0, 1, 0])
})

test('asset lookup recognizes a migrated baseline for an existing installation', t => {
  const { db, run } = fixture(t)
  run(() => {}, { devices: [device] })
  db.exec('DELETE FROM enrollment_event')
  run(registry => expectRecord(registry, active(device, 'baseline')), { devices: [device] })
})

test('asset lookup revalidates identity and administrator role before strict query parsing', t => {
  const { db, run } = fixture(t)
  run(registry => {
    assert.throws(() => lookup(registry, device.id, null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => lookup(registry, device.id, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
    for (const identity of [{ issuer: 'other-issuer' }, { subject: 'other-subject' }]) {
      assert.throws(() => lookup(registry, device.id, { ...admin, ...identity }),
        { status: 403, code: 'no-membership' })
    }
    for (const query of ['', 'device=', 'device=x&device=x', 'device=x&generation=1', 'device=x&extra=y',
      'device=x%0A', 'device=x%2Fy', 'device=%C3%A9', `device=${'x'.repeat(65)}`]) {
      assert.throws(() => registry.assetLookup(admin, new URLSearchParams(query)),
        { status: 400, code: 'invalid-query' })
    }
    assert.deepEqual(auditRows(db), [])
  }, { devices: [device] })
})

for (const [fault, mutate, restore] of [
  ['changed', "UPDATE organization SET id = 'other-org' WHERE singleton = 1",
    "UPDATE organization SET id = 'org' WHERE singleton = 1"],
  ['deleted', 'DELETE FROM organization WHERE singleton = 1', "INSERT INTO organization VALUES (1, 'org')"],
]) {
  test(`asset lookup rejects a ${fault} organization while the registry is running`, t => {
    const { db, run } = fixture(t)
    const asset = { ...planned, id: 'Asset_2' }
    const records = [
      [device.id, active(device, 'registered')],
      [asset.id, { kind: 'planned', siteId: asset.site, name: asset.name }],
      ['missing', null],
    ]
    run(registry => {
      for (const [id, record] of records) expectRecord(registry, record, id)
      const before = auditRows(db)
      const expectedAudits = [1, 1, 0].map(auditRecord)
      assert.deepEqual(before, expectedAudits)

      db.exec(mutate)
      assert.throws(() => lookup(registry, device.id, null), { status: 401, code: 'unauthenticated' })
      assert.throws(() => lookup(registry, device.id, { ...viewer, role: 'admin' }),
        { status: 403, code: 'forbidden' })
      assert.throws(() => registry.assetLookup(admin, new URLSearchParams('device=x&device=x')),
        { status: 400, code: 'invalid-query' })
      for (const [id] of records) {
        assert.throws(() => lookup(registry, id), { status: 503, code: 'unavailable' })
      }
      assert.deepEqual(auditRows(db), before)

      db.exec(restore)
      for (const [id, record] of records) expectRecord(registry, record, id)
      assert.deepEqual(auditRows(db), [...before, ...expectedAudits])
    }, { devices: [device], plannedAssets: [asset] })
  })
}

for (const kind of ['active', 'retired']) {
  test(`asset lookup rejects missing certificate usage for a ${kind} installation and permits retry`, t => {
    const { db, run } = fixture(t)
    const retired = kind === 'retired'
    if (retired) run(() => {}, { devices: [device] })
    const record = retired
      ? { kind: 'retired', siteId: site, generation: 1, retiredAt: time }
      : active(device, 'registered')
    run(registry => {
      expectRecord(registry, record)
      const before = auditRows(db)
      assert.deepEqual(before, [auditRecord(1)])

      const removed = db.prepare('DELETE FROM used_certificate WHERE fingerprint = ?').run(device.fingerprint)
      assert.equal(removed.changes, 1)
      assert.throws(() => lookup(registry), { status: 503, code: 'unavailable' })
      assert.deepEqual(auditRows(db), before)

      db.prepare('INSERT INTO used_certificate (fingerprint) VALUES (?)').run(device.fingerprint)
      expectRecord(registry, record)
      assert.deepEqual(auditRows(db), [...before, auditRecord(1)])
    }, { devices: retired ? [] : [device] })
  })
}

for (const [name, timing, mutation] of [
  ['ignored insert', 'BEFORE', 'SELECT RAISE(IGNORE)'],
  ['deleted insert', 'AFTER', 'DELETE FROM asset_lookup_audit WHERE rowid = NEW.rowid'],
  ['altered insert', 'AFTER', "UPDATE asset_lookup_audit SET actor_hash = 'wrong' WHERE rowid = NEW.rowid"],
  ['extra insert', 'AFTER', `
    INSERT INTO asset_lookup_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (NEW.organization_id, NEW.actor_hash, NEW.recorded_at, 1)
  `],
  ['altered prior audit', 'AFTER', 'UPDATE asset_lookup_audit SET returned_count = 0 WHERE rowid < NEW.rowid'],
  ['failed insert', 'BEFORE', "SELECT RAISE(ABORT, 'fixture audit failure')"],
]) {
  test(`asset lookup rolls back audit writes on ${name} and permits retry`, t => {
    const { db, run } = fixture(t)
    run(registry => {
      const record = active(device, 'registered')
      expectRecord(registry, record)
      const before = auditRows(db)
      assert.deepEqual(before, [auditRecord(1)])

      db.exec(`
        CREATE TRIGGER break_asset_audit ${timing} INSERT ON asset_lookup_audit
        WHEN NEW.returned_count = 0 BEGIN ${mutation}; END
      `)
      assert.throws(() => lookup(registry, 'missing'), { status: 503, code: 'unavailable' })
      assert.deepEqual(auditRows(db), before)

      db.exec('DROP TRIGGER break_asset_audit')
      expectRecord(registry, null, 'missing')
      expectRecord(registry, record)
      assert.deepEqual(auditRows(db), [...before, auditRecord(0), auditRecord(1)])
    }, { devices: [device] })
  })
}
