import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'a', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const sites = [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }]
const time = '2026-01-01T00:00:00.123Z'
const recovery = { recovery: '1' }
const unavailable = { status: 503, code: 'unavailable' }

function device(index, site = 'north', generation = 1) {
  return {
    id: `pc${index}`, name: 'Test PC', site, generation,
    fingerprint: (index * 100 + generation).toString(16).padStart(64, '0'),
  }
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-retired-recovery-'))
  const db = join(directory, 'registry.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))

  function run(devices, inspect = () => {}) {
    const registry = createRegistry({
      db, devices, sites, members: [admin, viewer],
      organization: { id: 'org', label: 'Test organization' },
    })
    try {
      return inspect(registry)
    } finally {
      registry.close()
    }
  }

  function sql(inspect) {
    const database = new DatabaseSync(db)
    try {
      return inspect(database)
    } finally {
      database.close()
    }
  }

  const audit = () => sql(database => database.prepare(`
    SELECT actor_hash, recorded_at, returned_count FROM retired_recovery_audit ORDER BY rowid
  `).all().map(row => ({ ...row })))
  return { run, sql, audit }
}

function read(registry, query = {}, member = admin) {
  return registry.retired(member, new URLSearchParams(query))
}

function toggle(registry, id, action) {
  const { revision } = registry.detail(admin, id).device.reportControl
  registry.controlReport(admin, id, { action, revision })
}

function recordRecovery(registry, id, state) {
  toggle(registry, id, 'suspend')
  let current = registry.fieldRecovery(admin, id)
  for (const action of state === 'confirmed' ? ['request', 'confirm'] : ['request']) {
    const { revision, controlRevision } = current
    current = registry.fieldRecovery(admin, id, { action, revision, controlRevision })
  }
  assert.equal(current.state, state)
}

test('opt-in adds only the retirement state to filtered legacy results across restart', t => {
  const { run, audit } = fixture(t)
  const fleet = [device(1), device(2), device(3), device(4), device(5, 'south')]
  run(fleet, registry => {
    recordRecovery(registry, 'pc2', 'pending')
    recordRecovery(registry, 'pc3', 'confirmed')
    recordRecovery(registry, 'pc4', 'pending')
    toggle(registry, 'pc4', 'resume')
  })
  const query = {
    q: 'PC', site: 'north', generation: '1', retiredFrom: '2026-01-01', retiredTo: '2026-01-01',
  }
  const legacy = run([], registry => read(registry, query))
  assert.deepEqual(audit(), [])
  assert.deepEqual(Object.keys(legacy).sort(), ['generation', 'items', 'nextCursor', 'scopeRevision', 'total'])
  assert.deepEqual(legacy.items.map(row => row.id), ['pc4', 'pc3', 'pc2', 'pc1'])
  for (const row of legacy.items) {
    assert.deepEqual(Object.keys(row).sort(), ['events', 'generation', 'id', 'retiredAt', 'siteId'])
  }

  const states = ['unknown', 'confirmed', 'pending', 'unknown']
  for (let restart = 0; restart < 2; restart++) {
    run([], registry => {
      const current = read(registry, query)
      assert.deepEqual(current.items, legacy.items)
      assert.deepEqual(read(registry, { ...query, ...recovery }), {
        ...current,
        recovery: true,
        items: current.items.map((row, index) => ({ ...row, recoveryAtRetirement: states[index] })),
      })
    })
  }
  assert.deepEqual(audit(), Array.from({ length: 2 }, () => ({
    actor_hash: actorHash(admin), recorded_at: time, returned_count: 4,
  })))
})

test('retirement at a new site cannot inherit recovery from the prior assignment', t => {
  const { run } = fixture(t)
  run([device(1)], registry => recordRecovery(registry, 'pc1', 'confirmed'))
  run([device(1, 'south')])
  run([], registry => {
    const { items: [row], total } = read(registry, recovery)
    assert.equal(total, 1)
    assert.equal(row.siteId, 'south')
    assert.equal(row.recoveryAtRetirement, 'unknown')
  })
})

test('re-enrollment excludes the active installation and never inherits the earlier generation', t => {
  const { run } = fixture(t)
  run([device(1)], registry => recordRecovery(registry, 'pc1', 'confirmed'))
  run([], registry => {
    assert.equal(read(registry, recovery).items[0].recoveryAtRetirement, 'confirmed')
  })
  run([device(1, 'north', 2)], registry => {
    assert.deepEqual(read(registry, recovery).items, [])
    toggle(registry, 'pc1', 'suspend')
  })
  run([], registry => {
    const { items: [row], total } = read(registry, recovery)
    assert.equal(total, 1)
    assert.equal(row.generation, 2)
    assert.equal(row.recoveryAtRetirement, 'unknown')
  })
})

for (const [label, ...mutations] of [
  ['reporting resumes', 'UPDATE report_control SET suspended = 0, revision = revision + 1'],
  ['a different suspension round is current', 'UPDATE report_control SET revision = revision + 2'],
  ['a legacy retirement lacks both references', 'DELETE FROM retired_recovery_binding', 'DELETE FROM retired_recovery_witness'],
]) {
  test(`retired recovery is unknown when ${label}`, t => {
    const { run, sql } = fixture(t)
    run([device(1)], registry => recordRecovery(registry, 'pc1', 'pending'))
    run([], registry => {
      assert.equal(read(registry, recovery).items[0].recoveryAtRetirement, 'pending')
    })
    for (const mutation of mutations) {
      assert.equal(sql(database => database.prepare(mutation).run().changes), 1)
    }
    run([], registry => {
      assert.equal(read(registry, recovery).items[0].recoveryAtRetirement, 'unknown')
    })
  })
}

test('rejects viewers, forged administrator roles and malformed opt-in without auditing', t => {
  const { run, audit } = fixture(t)
  run([device(1)])
  run([], registry => {
    for (const member of [viewer, { ...viewer, role: 'admin' }]) {
      assert.throws(() => read(registry, recovery, member), { status: 403, code: 'forbidden' })
    }
    for (const query of [
      'recovery=', 'recovery=0', 'recovery=01', 'recovery=true',
      'recovery=%201', 'recovery=1%0A', 'recovery=1&recovery=1',
    ]) {
      assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' }, query)
    }
  })
  assert.deepEqual(audit(), [])
})

test('binds cursors to recovery mode and verifies only rows on the requested page', t => {
  const { run, sql, audit } = fixture(t)
  const fleet = Array.from({ length: 21 }, (_, index) => device(index))
  run(fleet, registry => recordRecovery(registry, 'pc0', 'pending'))
  run([])
  assert.equal(sql(database => database.prepare(
    "DELETE FROM field_recovery_audit WHERE id = 'pc0' AND action = 'request'",
  ).run().changes), 1)

  run([], registry => {
    const legacy = read(registry)
    const first = read(registry, recovery)
    assert.equal(first.total, 21)
    assert.equal(first.items.length, 20)
    assert.ok(first.items.every(row => row.recoveryAtRetirement === 'unknown'))
    assert.ok(first.nextCursor)
    assert.ok(legacy.nextCursor)
    const expired = { status: 400, code: 'cursor-expired' }
    assert.throws(() => read(registry, { ...recovery, cursor: legacy.nextCursor }), expired)
    assert.throws(() => read(registry, { cursor: first.nextCursor }), expired)
    const second = { ...recovery, cursor: first.nextCursor }
    assert.throws(() => read(registry, second), unavailable)
    assert.deepEqual(read(registry, { cursor: legacy.nextCursor }).items.map(row => row.id), ['pc0'])
    assert.deepEqual(audit().map(row => row.returned_count), [20])

    sql(database => database.exec(`
      INSERT INTO field_recovery_audit
        (action, actor_hash, id, generation, binding, report_control_revision, recorded_at)
      SELECT action, actor_hash, id, generation, binding, report_control_revision, recorded_at
      FROM field_recovery_event WHERE id = 'pc0' AND action = 'request'
    `))
    const page = read(registry, second)
    assert.equal(page.nextCursor, null)
    assert.deepEqual(page.items.map(row => [row.id, row.recoveryAtRetirement]), [['pc0', 'pending']])
  })
  assert.deepEqual(audit().map(row => row.returned_count), [20, 1])
})

for (const [label, trigger] of [
  ['suppress', 'BEFORE INSERT ON retired_recovery_audit BEGIN SELECT RAISE(IGNORE); END'],
  ['replace', `AFTER INSERT ON retired_recovery_audit BEGIN
    UPDATE retired_recovery_audit SET returned_count = 0 WHERE rowid = NEW.rowid;
  END`],
  ['duplicate', `AFTER INSERT ON retired_recovery_audit BEGIN
    INSERT INTO retired_recovery_audit (actor_hash, recorded_at, returned_count)
    VALUES (NEW.actor_hash, NEW.recorded_at, NEW.returned_count);
  END`],
]) {
  test(`rejects and rolls back a retired recovery read when a trigger can ${label} its audit`, t => {
    const { run, sql, audit } = fixture(t)
    run([device(1)], registry => recordRecovery(registry, 'pc1', 'pending'))
    run([])
    sql(database => database.exec(`CREATE TRIGGER change_audit ${trigger};`))
    run([], registry => {
      assert.throws(() => read(registry, recovery), unavailable)
      assert.equal(read(registry).total, 1)
      assert.deepEqual(audit(), [])
      sql(database => database.exec('DROP TRIGGER change_audit'))
      assert.equal(read(registry, recovery).items[0].recoveryAtRetirement, 'pending')
    })
    assert.deepEqual(audit().map(row => row.returned_count), [1])
  })
}

test('rejects substitution of a confirmed prior site binding in the same suspension round', t => {
  const { run, sql, audit } = fixture(t)
  run([device(1)], registry => recordRecovery(registry, 'pc1', 'confirmed'))
  run([device(1, 'south')])
  run([])
  sql(db => {
    const prior = db.prepare("SELECT binding, report_control_revision FROM field_recovery_event WHERE action = 'confirm'").get()
    const saved = db.prepare('SELECT site, binding, control_revision FROM retired_recovery_binding').get()
    assert.equal(saved.site, 'south')
    assert.notEqual(saved.binding, prior.binding)
    assert.equal(saved.control_revision, prior.report_control_revision)
    assert.equal(db.prepare('UPDATE retired_recovery_binding SET binding = ?').run(prior.binding).changes, 1)
  })
  run([], registry => assert.throws(() => read(registry, recovery), unavailable))
  assert.deepEqual(audit(), [])
})

for (const mutation of [
  'DELETE FROM retired_recovery_binding',
  'DELETE FROM retired_recovery_witness',
  'UPDATE retired_recovery_witness SET control_revision = control_revision + 2',
]) {
  test(`rejects incomplete or inconsistent retirement evidence after ${mutation}`, t => {
    const { run, sql, audit } = fixture(t)
    run([device(1)], registry => recordRecovery(registry, 'pc1', 'pending'))
    run([])
    assert.equal(sql(db => db.prepare(mutation).run().changes), 1)
    run([], registry => assert.throws(() => read(registry, recovery), unavailable))
    assert.deepEqual(audit(), [])
  })
}

test('suppressed witness insertion rolls back retirement and its binding', t => {
  const { run, sql } = fixture(t)
  run([device(1)], registry => recordRecovery(registry, 'pc1', 'pending'))
  sql(db => db.exec(`CREATE TRIGGER suppress_witness BEFORE INSERT ON retired_recovery_witness
    BEGIN SELECT RAISE(IGNORE); END`))
  assert.throws(() => run([]), unavailable)
  sql(db => {
    assert.equal(db.prepare('SELECT active FROM installation').get().active, 1)
    assert.equal(db.prepare("SELECT 1 FROM enrollment_event WHERE kind = 'retired'").get(), undefined)
    assert.equal(db.prepare('SELECT 1 FROM retired_recovery_binding').get(), undefined)
    assert.equal(db.prepare('SELECT 1 FROM retired_recovery_witness').get(), undefined)
    db.exec('DROP TRIGGER suppress_witness')
  })
  run([], registry => assert.equal(read(registry, recovery).items[0].recoveryAtRetirement, 'pending'))
})
