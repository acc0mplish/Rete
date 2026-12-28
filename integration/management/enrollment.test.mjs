import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1', 's2'] }
const device = (site, generation = 1) => ({
  id: 'pc1', name: 'PC', site, generation, fingerprint: generation.toString(16).padStart(64, '0'),
})
const notFound = { status: 404, code: 'not-found' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'registry.sqlite')
  const config = {
    db,
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
  }
  return {
    run(devices, inspect = () => {}, overrides = {}) {
      const registry = createRegistry({ ...config, devices, ...overrides })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql(sql) {
      const database = new DatabaseSync(db)
      try {
        database.exec(sql)
      } finally {
        database.close()
      }
    },
    snapshot() {
      const database = new DatabaseSync(db, { readOnly: true })
      try {
        return {
          installation: database.prepare('SELECT * FROM installation ORDER BY id').all(),
          usedCertificate: database.prepare('SELECT * FROM used_certificate ORDER BY fingerprint').all(),
          assignment: database.prepare('SELECT * FROM assignment ORDER BY id').all(),
          enrollmentEvent: database.prepare('SELECT * FROM enrollment_event ORDER BY sequence').all(),
        }
      } finally {
        database.close()
      }
    },
  }
}

function enrollment(registry) {
  const result = registry.detail(admin, 'pc1').device.enrollment
  for (const event of result.events) {
    assert.equal(new Date(event.recordedAt).toISOString(), event.recordedAt)
    assert.deepEqual(Object.keys(event).sort(), ['generation', 'kind', 'recordedAt', 'siteId'])
  }
  return result
}

const transitions = ({ events }) => events.map(({ kind, generation, siteId }) => [kind, generation, siteId])

test('reconciliation persists enrollment transitions once and scopes admin detail', t => {
  const { run } = fixture(t)
  const first = run([device('s1')], enrollment)
  assert.equal(first.generation, 1)
  assert.deepEqual(transitions(first), [['registered', 1, 's1']])
  assert.deepEqual(run([device('s1')], enrollment), first)
  run([device('s2')])
  run([device('s1', 2)])
  run([], registry => assert.throws(() => registry.detail(admin, 'pc1'), notFound))
  const latest = run([device('s2', 3)], registry => {
    assert.equal(Object.hasOwn(registry.detail(viewer, 'pc1').device, 'enrollment'), false)
    const [row] = registry.list(admin, new URLSearchParams()).items
    assert.equal(Object.hasOwn(row, 'enrollment'), false)
    assert.throws(() => registry.detail({ ...admin, issuer: 'other' }, 'pc1'),
      { status: 403, code: 'no-membership' })
    return enrollment(registry)
  })
  assert.equal(latest.generation, 3)
  assert.deepEqual(transitions(latest), [
    ['reactivated', 3, 's2'], ['retired', 2, 's1'], ['replaced', 2, 's1'],
    ['moved', 1, 's2'], ['registered', 1, 's1'],
  ])
  assert.deepEqual(run([device('s2', 3)], enrollment), latest)
  const otherOrg = { organization: { id: 'other', label: 'Other' } }
  assert.throws(() => run([device('s2', 3)], enrollment, otherOrg),
    { status: 400, code: 'organization-mismatch' })
})

test('existing active binding is observed at migration and orders same-time events by insertion', t => {
  const { run, sql } = fixture(t)
  run([device('s1')])
  sql('DROP TABLE enrollment_event')
  const startedAt = new Date().toISOString()
  const migrated = run([device('s2')], enrollment)
  assert.deepEqual(transitions(migrated), [['moved', 1, 's2'], ['baseline', 1, 's1']])
  assert.ok(migrated.events[1].recordedAt >= startedAt)
  assert.equal(migrated.events[0].recordedAt, migrated.events[1].recordedAt)
  assert.deepEqual(run([device('s2')], enrollment), migrated)
})

test('detail keeps the latest 20 recorded transitions across a server clock rollback', t => {
  const { run } = fixture(t)
  const start = Date.UTC(2026, 0, 2)
  t.mock.timers.enable({ apis: ['Date'], now: start })
  run([device('s1')])

  const moves = []
  for (let index = 1; index <= 18; index++) {
    const siteId = index % 2 === 0 ? 's1' : 's2'
    const time = start + index * 1000
    t.mock.timers.setTime(time)
    run([device(siteId)])
    moves.unshift({ kind: 'moved', generation: 1, siteId, recordedAt: new Date(time).toISOString() })
  }

  const rollback = start - 60_000
  const recordedAt = new Date(rollback).toISOString()
  t.mock.timers.setTime(rollback)
  const replaced = { kind: 'replaced', generation: 2, siteId: 's2', recordedAt }
  const retired = { ...replaced, kind: 'retired' }
  const reactivated = { kind: 'reactivated', generation: 3, siteId: 's1', recordedAt }
  const query = new URLSearchParams()

  run([device('s2', 2)])
  run([], registry => {
    assert.throws(() => registry.detail(admin, 'pc1'), notFound)
    const { items } = registry.retired(admin, query)
    assert.equal(items.length, 1)
    assert.equal(items[0].id, 'pc1')
    assert.deepEqual(items[0].events, [retired, replaced, ...moves])
  })

  run([device('s1', 3)], registry => {
    assert.deepEqual(registry.retired(admin, query).items, [])
    assert.deepEqual(enrollment(registry), {
      generation: 3,
      events: [reactivated, retired, replaced, ...moves.slice(0, 17)],
    })
  })
})

test('detail filters removed sites before applying the history limit', t => {
  const { run } = fixture(t)
  for (let index = 0; index < 24; index++) {
    run([device(index % 2 === 0 ? 's1' : 's2')])
  }
  const current = device('s2')
  assert.equal(run([current], enrollment).events.length, 20)
  const scoped = run([current], enrollment, { sites: [{ id: 's2', label: 'Busan' }] })
  assert.deepEqual(transitions(scoped), Array.from({ length: 12 }, () => ['moved', 1, 's2']))
})

test('later reconciliation failure rolls back enrollment events and binding changes', t => {
  const { run, sql } = fixture(t)
  const before = run([device('s1')], enrollment)
  sql(`
    CREATE TRIGGER reject_review_reconcile BEFORE INSERT ON site_review_outage
    BEGIN SELECT RAISE(ABORT, 'forced review failure'); END;
  `)
  assert.throws(() => run([device('s2', 2)]), /forced review failure/)
  sql('DROP TRIGGER reject_review_reconcile')
  assert.deepEqual(run([device('s1')], enrollment), before)
  assert.deepEqual(transitions(run([device('s2', 2)], enrollment)), [
    ['replaced', 2, 's2'], ['registered', 1, 's1'],
  ])
})

test('ignored replacement event rolls back the binding and allows retry with the same certificate', t => {
  const { run, sql, snapshot } = fixture(t)
  run([device('s1')])
  const before = snapshot()
  const replacement = device('s2', 2)
  sql(`
    CREATE TRIGGER ignore_enrollment_event BEFORE INSERT ON enrollment_event
    WHEN NEW.kind = 'replaced'
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => run([replacement]), /enrollment event insertion failed/)
  assert.deepEqual(snapshot(), before)

  sql('DROP TRIGGER ignore_enrollment_event')
  assert.deepEqual(transitions(run([replacement], enrollment)), [
    ['replaced', 2, 's2'], ['registered', 1, 's1'],
  ])
})

for (const { mutation, statement } of [
  { mutation: 'deletes the new event', statement: 'DELETE FROM enrollment_event WHERE sequence = NEW.sequence' },
  {
    mutation: 'changes the new generation',
    statement: 'UPDATE enrollment_event SET generation = NEW.generation + 1 WHERE sequence = NEW.sequence',
  },
  {
    mutation: 'inserts an extra event',
    statement: `INSERT INTO enrollment_event (id, kind, generation, site, recorded_at)
      VALUES (NEW.id, 'moved', NEW.generation, NEW.site, NEW.recorded_at)`,
  },
  {
    mutation: 'changes the previous event',
    statement: `UPDATE enrollment_event SET site = NEW.site WHERE id = NEW.id AND kind = 'registered'`,
  },
]) {
  test(`replacement rolls back when an insert trigger ${mutation}`, t => {
    const { run, sql, snapshot } = fixture(t)
    run([device('s1')])
    const replacement = device('s2', 2)
    sql(`
      CREATE TRIGGER mutate_enrollment_event AFTER INSERT ON enrollment_event
      WHEN NEW.kind = 'replaced'
      BEGIN ${statement}; END;
    `)
    const before = snapshot()
    assert.throws(() => run([replacement]), /enrollment event insertion failed/)
    assert.deepEqual(snapshot(), before)

    sql('DROP TRIGGER mutate_enrollment_event')
    assert.deepEqual(transitions(run([replacement], enrollment)), [
      ['replaced', 2, 's2'], ['registered', 1, 's1'],
    ])
  })
}

for (const { binding, prepare, expected } of [
  { binding: 'previous', prepare: '', expected: [['moved', 1, 's2'], ['baseline', 1, 's1']] },
  { binding: 'current', prepare: 'DELETE FROM assignment;', expected: [['baseline', 1, 's2']] },
]) {
  test(`ignored baseline for the ${binding} binding rolls back reconciliation`, t => {
    const { run, sql, snapshot } = fixture(t)
    run([device('s1')])
    sql(`
      DELETE FROM enrollment_event;
      ${prepare}
      CREATE TRIGGER ignore_enrollment_event BEFORE INSERT ON enrollment_event
      WHEN NEW.kind = 'baseline'
      BEGIN SELECT RAISE(IGNORE); END;
    `)
    const before = snapshot()
    assert.throws(() => run([device('s2')]), /enrollment event insertion failed/)
    assert.deepEqual(snapshot(), before)

    sql('DROP TRIGGER ignore_enrollment_event')
    assert.deepEqual(transitions(run([device('s2')], enrollment)), expected)
  })
}
