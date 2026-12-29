import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'a', role: 'admin', sites: [] }
const north = { id: 'pc1', name: 'PC', fingerprint: 'a'.repeat(64), generation: 1, site: 'north' }
const south = { ...north, site: 'south' }

function fixture(t, { seedReceipt = false } = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-retired-binding-'))
  const path = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function start(device, inspect = () => {}) {
    const registry = createRegistry({
      db: path, devices: device ? [device] : [], members: [admin],
      sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
      organization: { id: 'org', label: 'Fleet' },
    })
    try {
      return inspect(registry)
    } finally {
      registry.close()
    }
  }

  start(north, registry => {
    if (seedReceipt) {
      assert.deepEqual(registry.report(north.fingerprint, {
        id: north.id, generation: north.generation, sequence: 1, os: 'linux', version: '1.2.3',
      }), { accepted: true })
    }
    const { revision } = registry.detail(admin, north.id).device.reportControl
    registry.controlReport(admin, north.id, { action: 'suspend', revision })
    const current = registry.fieldRecovery(admin, north.id)
    const result = registry.fieldRecovery(admin, north.id, {
      action: 'request', revision: current.revision, controlRevision: current.controlRevision,
    })
    assert.equal(result.state, 'pending')
  })
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const binding = () => db.prepare('SELECT binding FROM assignment WHERE id = ?').get(north.id).binding
  function retireAndCheckState(site, expected) {
    start(null, registry => {
      const { items } = registry.retired(admin, new URLSearchParams({ recovery: '1' }))
      assert.equal(items.length, 1)
      assert.equal(items[0].siteId, site)
      assert.equal(items[0].recoveryAtRetirement, expected)
    })
  }
  function retire(site, expected, expectedCount = expected === 'unknown' ? 0 : 1) {
    retireAndCheckState(site, expected)
    for (const table of ['retired_recovery_binding', 'retired_recovery_witness']) {
      assert.equal(db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n, expectedCount, table)
    }
  }
  return { db, start, binding, retire, retireAndCheckState }
}

function changeControl(registry, action) {
  const { revision } = registry.detail(admin, north.id).device.reportControl
  registry.controlReport(admin, north.id, { action, revision })
}

for (const scenario of ['resumed', 'resuspended']) {
  function advancePastConfirmation({ db, start }) {
    const control = db.prepare('SELECT suspended, revision FROM report_control WHERE id = ? AND generation = ?')
    const earlier = control.get(north.id, north.generation)
    assert.equal(earlier.suspended, 1)
    start(north, registry => {
      const { revision, controlRevision } = registry.fieldRecovery(admin, north.id)
      const confirmed = registry.fieldRecovery(admin, north.id, { action: 'confirm', revision, controlRevision })
      assert.equal(confirmed.state, 'confirmed')
      changeControl(registry, 'resume')
      if (scenario === 'resuspended') changeControl(registry, 'suspend')
    })

    const latest = control.get(north.id, north.generation)
    assert.equal(latest.suspended, Number(scenario === 'resuspended'))
    assert.ok(latest.revision > earlier.revision)
    return { earlier, latest }
  }

  test(`retirement returns unknown when control was restored before retirement after reporting was ${scenario}`, t => {
    const { db, start, retireAndCheckState } = fixture(t)
    const { earlier } = advancePastConfirmation({ db, start })
    db.prepare('UPDATE report_control SET suspended = ?, revision = ? WHERE id = ? AND generation = ?')
      .run(earlier.suspended, earlier.revision, north.id, north.generation)
    retireAndCheckState(north.site, 'unknown')
  })

  test(`retirement rolls back if assignment deletion restores confirmed control after reporting was ${scenario}`, t => {
    const { db, start, retire } = fixture(t)
    const { earlier, latest } = advancePastConfirmation({ db, start })
    const tables = ['installation', 'assignment', 'retired_assignment', 'report_control',
      'field_recovery_event', 'retired_recovery_binding', 'retired_recovery_witness']
    const snapshot = () => tables.map(table => db.prepare(`SELECT * FROM ${table}`).all())
    const before = snapshot()
    db.exec(`CREATE TRIGGER restore_control AFTER DELETE ON assignment
      BEGIN
        UPDATE report_control SET suspended = 1, revision = ${earlier.revision}
        WHERE id = OLD.id AND generation = OLD.generation;
      END`)
    assert.throws(() => start(null), { status: 503, code: 'unavailable' })
    assert.deepEqual(snapshot(), before)

    db.exec('DROP TRIGGER restore_control')
    retire('north', 'unknown', 1)
    for (const table of ['retired_recovery_binding', 'retired_recovery_witness']) {
      const row = db.prepare(`SELECT suspended, control_revision FROM ${table}`).get()
      assert.equal(row.suspended, latest.suspended, table)
      assert.equal(row.control_revision, latest.revision, table)
    }
  })
}

test('retirement preserves pending recovery after a move with a nonzero control baseline and resuspension', t => {
  const { db, start, binding, retireAndCheckState } = fixture(t)
  const original = binding()
  const control = db.prepare('SELECT revision FROM report_control WHERE id = ? AND generation = ?')
  const baseline = control.get(north.id, north.generation).revision
  assert.ok(baseline > 0)
  start(south, registry => {
    assert.notEqual(binding(), original)
    assert.equal(control.get(south.id, south.generation).revision, baseline)
    changeControl(registry, 'resume')
    changeControl(registry, 'suspend')
    const { revision, controlRevision } = registry.fieldRecovery(admin, south.id)
    const result = registry.fieldRecovery(admin, south.id, { action: 'request', revision, controlRevision })
    assert.equal(result.state, 'pending')
  })
  assert.equal(db.prepare(`SELECT action FROM field_recovery_event
    WHERE binding = ? AND report_control_revision = ?`).get(binding(), baseline + 2).action, 'request')
  retireAndCheckState(south.site, 'pending')
})

for (const [scenario, change] of [
  ['both snapshots move to another sequence', `
    UPDATE retired_recovery_binding SET sequence = sequence + 1;
    UPDATE retired_recovery_witness SET sequence = sequence + 1;
  `],
  ...['retired_recovery_binding', 'retired_recovery_witness'].map(table => [
    `${table} has duplicate device generation evidence`, `
      INSERT INTO ${table} (sequence, id, generation, site, binding, retired_at, suspended, control_revision)
      SELECT sequence + 1, id, generation, site, binding, retired_at, suspended, control_revision FROM ${table};
    `,
  ]),
]) {
  test(`retired recovery fails without audit when ${scenario}`, t => {
    const { db, start, retire } = fixture(t)
    retire('north', 'pending')
    const audit = db.prepare('SELECT * FROM retired_recovery_audit ORDER BY rowid')
    const before = audit.all()
    db.exec(change)
    start(null, registry => {
      assert.throws(() => registry.retired(admin, new URLSearchParams({ recovery: '1' })),
        { status: 503, code: 'unavailable' })
    })
    assert.deepEqual(audit.all(), before)
  })
}

for (const destination of [south, north]) {
  test(`pre-retirement binding swap after moving to ${destination.site} cannot restore earlier recovery`, t => {
    const { db, start, binding, retire } = fixture(t)
    const original = binding()
    start(south)
    if (destination === north) start(north)
    const latest = binding()
    assert.notEqual(latest, original)
    db.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run(original, north.id)
    start(destination)
    assert.equal(db.prepare('SELECT binding FROM retired_assignment WHERE id = ?').get(north.id).binding, latest)
    retire(destination.site, 'unknown')
  })
}

test('movement rolls back when a site trigger restores the old assignment binding', t => {
  const { db, start, binding } = fixture(t)
  const original = binding()
  const assignment = db.prepare('SELECT site, binding FROM assignment WHERE id = ?')
  const evidence = db.prepare('SELECT site, binding FROM retired_assignment WHERE id = ?')
  db.exec(`CREATE TRIGGER restore_binding AFTER UPDATE OF site ON assignment
    WHEN OLD.site = 'north' AND NEW.site = 'south'
    BEGIN UPDATE assignment SET binding = OLD.binding WHERE id = NEW.id; END`)
  assert.throws(() => start(south), { status: 503, code: 'unavailable' })
  assert.equal(binding(), original)
  assert.equal(assignment.get(north.id).site, 'north')
  assert.deepEqual(evidence.get(north.id), assignment.get(north.id))

  db.exec('DROP TRIGGER restore_binding')
  start(south)
  assert.notEqual(binding(), original)
  assert.equal(assignment.get(north.id).site, 'south')
  assert.deepEqual(evidence.get(north.id), assignment.get(north.id))
})

for (const [scenario, trigger] of [
  ['observation reset switches site before assignment reconciliation', `
    AFTER UPDATE OF received_at ON installation
    WHEN OLD.received_at IS NOT NULL AND NEW.received_at IS NULL
    BEGIN UPDATE assignment SET site = 'south' WHERE id = NEW.id AND site = 'north'; END`],
  ['first receipt deletion restores the old binding after assignment reconciliation', `
    AFTER DELETE ON first_receipt
    BEGIN UPDATE assignment SET binding = OLD.binding WHERE id = 'pc1' AND site = 'south'; END`],
]) {
  test(`same-generation move rolls back when ${scenario}`, t => {
    const { db, start } = fixture(t, { seedReceipt: true })
    const assignment = db.prepare('SELECT site, generation, binding FROM assignment WHERE id = ?')
    const evidence = db.prepare('SELECT site, generation, binding FROM retired_assignment WHERE id = ?')
    const observation = db.prepare('SELECT * FROM installation WHERE id = ?')
    const receipts = db.prepare('SELECT * FROM first_receipt')
    const original = assignment.get(north.id)
    const reported = observation.get(north.id)
    const before = receipts.all()
    assert.deepEqual(before.map(row => row.binding), [original.binding])
    assert.notEqual(reported.received_at, null)
    assert.deepEqual(evidence.get(north.id), original)

    db.exec(`CREATE TRIGGER corrupt_move ${trigger}`)
    assert.throws(() => start(south), { status: 503, code: 'unavailable' })
    assert.deepEqual(assignment.get(north.id), original)
    assert.deepEqual(evidence.get(north.id), original)
    assert.deepEqual(observation.get(north.id), reported)
    assert.deepEqual(receipts.all(), before)

    db.exec('DROP TRIGGER corrupt_move')
    start(south)
    const moved = assignment.get(north.id)
    assert.equal(moved.site, south.site)
    assert.equal(moved.generation, north.generation)
    assert.notEqual(moved.binding, original.binding)
    assert.deepEqual(evidence.get(north.id), moved)
    assert.equal(observation.get(north.id).received_at, null)
    assert.deepEqual(receipts.all(), [])
  })
}

test('unchanged restarts preserve the initial assignment without writing evidence', t => {
  const { db, start, retire } = fixture(t)
  for (const action of ['INSERT', 'UPDATE', 'DELETE']) {
    db.exec(`CREATE TRIGGER reject_${action} BEFORE ${action} ON retired_assignment
      BEGIN SELECT RAISE(ABORT, 'unexpected evidence write'); END`)
  }
  start(north)
  start(north)
  retire('north', 'pending')
})

test('legacy assignments remain untracked across restart and retirement', t => {
  const { db, start, retire } = fixture(t)
  db.exec('DROP TABLE retired_assignment')
  start(north)
  assert.equal(db.prepare('SELECT count(*) AS n FROM retired_assignment').get().n, 0)
  retire('north', 'unknown')
})

for (const [timing, action] of [
  ['BEFORE', 'SELECT RAISE(IGNORE)'],
  ['AFTER', 'UPDATE retired_assignment SET binding = OLD.binding WHERE id = NEW.id'],
]) {
  test(`movement rolls back on evidence fault imposed ${timing} update`, t => {
    const { db, start, binding, retire } = fixture(t)
    const original = binding()
    db.exec(`CREATE TRIGGER fault ${timing} UPDATE ON retired_assignment BEGIN ${action}; END`)
    assert.throws(() => start(south), { status: 503, code: 'unavailable' })
    assert.equal(binding(), original)
    retire('north', 'pending')
  })
}
