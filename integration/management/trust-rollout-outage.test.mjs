import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, device, fixture, iso, observation, page, pc, read, report, rollout, row, unavailable,
} from './tests/trust-rollout-fixture.mjs'

const trustTables = ['trust_rollout_state', 'trust_rollout_observation', 'trust_rollout_read_audit']

test('deleted trust rollout baseline cannot authorize a lower revision', t => {
  const f = fixture(t)
  const registry = f.open()
  report(registry, pc, 1, observation())
  assert.equal(f.db.prepare('DELETE FROM trust_rollout_state').run().changes, 1)
  const before = trustTables.map(f.rows)
  assert.throws(() => f.open({ trustRollout: { ...rollout, revision: 1 } }), unavailable)
  assert.deepEqual(trustTables.map(f.rows), before)
})

for (const missing of trustTables) {
  test(`partial trust rollout schema cannot recreate ${missing}`, t => {
    const f = fixture(t)
    f.open()
    f.db.exec(`DROP TABLE ${missing}`)
    const remaining = trustTables.filter(table => table !== missing)
    const before = remaining.map(f.rows)
    assert.throws(() => f.open(), unavailable)
    assert.equal(f.db.prepare('SELECT 1 FROM sqlite_schema WHERE name = ?').get(missing), undefined)
    assert.deepEqual(remaining.map(f.rows), before)
  })
}

for (const [table, column] of [
  ['trust_rollout_observation', 'status'],
  ['trust_rollout_read_audit', 'returned_count'],
]) {
  test(`missing ${table}.${column} rolls back startup and preserves the live registry`, t => {
    const f = fixture(t)
    const registry = f.open()
    report(registry, pc, 1, observation())
    const current = [row(pc, 'target', iso())]
    page(registry, current)
    f.db.exec(`ALTER TABLE ${table} RENAME COLUMN ${column} TO damaged`)
    const before = trustTables.map(f.rows)
    assert.throws(() => f.open({ trustRollout: { ...rollout, revision: 3 } }), unavailable)
    assert.deepEqual(trustTables.map(f.rows), before)
    f.db.exec(`ALTER TABLE ${table} RENAME COLUMN damaged TO ${column}`)
    page(registry, current)
    report(registry, pc, 2, observation())
  })
}

for (const binding of [null, '00000000-0000-4000-8000-000000000001']) {
  test(`trust rollout rejects a ${binding === null ? 'null' : 'replaced'} binding after a report without auditing`, t => {
    const f = fixture(t)
    const registry = f.open()
    report(registry, pc, 1, observation())
    page(registry, [row(pc, 'target', iso())])
    const before = f.rows('trust_rollout_read_audit')
    if (binding === null) {
      // Model a damaged schema while leaving the original NOT NULL column intact.
      f.db.exec(`
        ALTER TABLE assignment RENAME COLUMN binding TO original_binding;
        ALTER TABLE assignment ADD COLUMN binding TEXT;
        UPDATE assignment SET binding = original_binding;
      `)
    }
    assert.equal(f.db.prepare('UPDATE assignment SET binding = ? WHERE id = ? AND binding IS NOT ?')
      .run(binding, pc.id, binding).changes, 1)
    assert.throws(() => read(registry), unavailable)
    assert.deepEqual(f.rows('trust_rollout_read_audit'), before)
  })
}

test('trust rollout accepts a configured site ID containing a dot', t => {
  const office = device('pc', 1, 'office.v1')
  const f = fixture(t, [office])
  const registry = f.open({ sites: [{ id: office.site, label: 'Office' }], members: [{ ...admin, sites: [office.site] }] })
  report(registry, office, 1, observation())
  page(registry, [row(office, 'target', iso())])
  assert.equal(f.rows('trust_rollout_read_audit').length, 1)
})

for (const [name, sql] of [
  ['missing assignment', "DELETE FROM assignment WHERE id = 'pc'"],
  ['extra active installation', "UPDATE installation SET active = 1 WHERE id = 'retired'"],
  ['inactive configured installation', "UPDATE installation SET active = 0 WHERE id = 'pc'"],
  ['site drift', "UPDATE assignment SET site = 's2' WHERE id = 'pc'"],
  ['assignment generation drift', "UPDATE assignment SET generation = 2 WHERE id = 'pc'"],
  ['installation generation drift', "UPDATE installation SET generation = 2 WHERE id = 'pc'"],
  ['fingerprint drift', "UPDATE installation SET fingerprint = lower(hex(zeroblob(32))) WHERE id = 'pc'"],
]) {
  test(`trust rollout rejects ${name} before auditing even with suspended and outage rows`, t => {
    const suspended = device('suspended', 2)
    const retired = device('retired', 3)
    const f = fixture(t, [pc, suspended])
    f.open({ devices: [pc, suspended, retired] })
    const registry = f.open({ collectionOutages: [{ site: pc.site, lastConfirmedAt: null }] })
    report(registry, pc, 1, observation())
    report(registry, suspended, 1, observation())
    registry.controlReport(admin, suspended.id, {
      action: 'suspend', revision: registry.detail(admin, suspended.id).device.reportControl.revision,
    })
    const snapshot = () => ['installation', 'assignment', 'report_control', 'site_review_outage'].map(f.rows)
    const original = snapshot()
    page(registry, [row(pc, 'outage'), row(suspended, 'suspended')])
    assert.deepEqual(snapshot(), original)
    const audit = f.rows('trust_rollout_read_audit')
    assert.equal(audit.length, 1)
    assert.equal(f.db.prepare(sql).run().changes, 1)
    const changed = snapshot()
    assert.throws(() => read(registry), unavailable)
    assert.deepEqual(f.rows('trust_rollout_read_audit'), audit)
    assert.deepEqual(snapshot(), changed)
  })
}

test('trust rollout refreshes site outages on each read and masks current reports and counts', t => {
  const previous = device('previous', 2)
  const unexpected = device('unexpected', 3)
  const suspended = device('suspended', 4)
  const other = device('other', 5, 's2')
  const f = fixture(t, [pc, previous, unexpected, suspended, other])
  const registry = f.open()
  report(registry, pc, 1, observation())
  report(registry, previous, 1, observation(rollout.previousKeyId))
  report(registry, unexpected, 1, observation('c'.repeat(32)))
  report(registry, suspended, 1, observation())
  report(registry, other, 1, observation())
  registry.controlReport(admin, suspended.id, {
    action: 'suspend', revision: registry.detail(admin, suspended.id).device.reportControl.revision,
  })
  const current = [
    row(other, 'target', iso()), row(pc, 'target', iso()), row(previous, 'previous', iso()),
    row(suspended, 'suspended'), row(unexpected, 'unexpected', iso()),
  ]
  page(registry, current)
  const update = f.db.prepare('UPDATE site_review_outage SET active = ? WHERE site = ?')
  assert.equal(update.run(1, pc.site).changes, 1)
  page(registry, [
    row(other, 'target', iso()), row(pc, 'outage'), row(previous, 'outage'),
    row(suspended, 'suspended'), row(unexpected, 'outage'),
  ])
  assert.equal(update.run(0, pc.site).changes, 1)
  page(registry, current)
})

test('configured outage still masks a report when the stored outage clears', t => {
  const f = fixture(t)
  const registry = f.open({ collectionOutages: [{ site: pc.site, lastConfirmedAt: null }] })
  report(registry, pc, 1, observation())
  assert.equal(f.db.prepare('UPDATE site_review_outage SET active = 0 WHERE site = ?').run(pc.site).changes, 1)
  page(registry, [row(pc, 'outage')])
})

test('trust rollout rejects invalid and missing outage rows without auditing a successful read', t => {
  const f = fixture(t)
  const registry = f.open()
  report(registry, pc, 1, observation())
  page(registry, [row(pc, 'target', iso())])
  const before = f.rows('trust_rollout_read_audit')
  f.db.exec('PRAGMA ignore_check_constraints = ON')
  try {
    assert.equal(f.db.prepare('UPDATE site_review_outage SET active = 2 WHERE site = ?').run(pc.site).changes, 1)
  } finally {
    f.db.exec('PRAGMA ignore_check_constraints = OFF')
  }
  assert.throws(() => read(registry), unavailable)
  assert.equal(f.db.prepare('DELETE FROM site_review_outage WHERE site = ?').run(pc.site).changes, 1)
  assert.throws(() => read(registry), unavailable)
  assert.deepEqual(f.rows('trust_rollout_read_audit'), before)
})

for (const event of ['AFTER UPDATE ON trust_rollout_state', 'BEFORE INSERT ON trust_rollout_state',
  'BEFORE DELETE ON trust_rollout_observation']) {
  test(`restart rolls back extra observation writes from ${event}`, t => {
    const f = fixture(t)
    const registry = f.open()
    report(registry, pc, 1, observation())
    page(registry, [row(pc, 'target', iso())])
    const before = trustTables.map(f.rows)
    f.db.exec(`CREATE TRIGGER damage ${event} BEGIN
      UPDATE trust_rollout_observation SET status = 'previous'; END`)
    const revision = event.includes('DELETE') ? rollout.revision + 1 : rollout.revision
    assert.throws(() => f.open({ trustRollout: { ...rollout, revision } }), unavailable)
    assert.deepEqual(trustTables.map(f.rows), before)
    page(registry, [row(pc, 'target', iso())])
  })
}

test('future receipt without observation fails before auditing', t => {
  const f = fixture(t)
  const registry = f.open()
  report(registry, pc, 1)
  page(registry, [row(pc, 'unreported')])
  const before = trustTables.map(f.rows)
  const future = iso(Date.now() + 1)
  assert.equal(f.db.prepare('UPDATE installation SET received_at = ? WHERE id = ?').run(future, pc.id).changes, 1)
  assert.throws(() => read(registry), unavailable)
  assert.deepEqual(trustTables.map(f.rows), before)
})
