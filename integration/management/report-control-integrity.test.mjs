import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const pc = { id: 'pc1', name: 'Office PC', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const operationId = '12345678-abcd-4abc-8abc-123456789001'
const now = '2026-05-01T12:00:00.000Z'
const unavailable = { status: 503, code: 'unavailable' }
const tables = [
  'report_control', 'report_control_event', 'report_watch', 'report_watch_scope',
  'report_watch_audit', 'field_return', 'field_return_receipt', 'report_recovery',
]

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(now) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-control-integrity-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let inspect
  t.after(() => {
    inspect?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db,
    devices: [pc],
    members: [admin],
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: pc.site, label: 'Seoul' }],
  })
  inspect = new DatabaseSync(db)
  const control = () => registry.detail(admin, pc.id).device.reportControl
  return {
    inspect,
    control,
    change: (action, revision = control().revision) =>
      registry.controlReport(admin, pc.id, { action, revision }),
    startWatch() {
      const { watch } = registry.reportWatch(admin, pc.id, {
        action: 'start', revision: control().revision, operationId,
      })
      assert.equal(watch.state, 'waiting')
    },
    report() {
      assert.deepEqual(registry.report(pc.fingerprint, {
        id: pc.id, generation: pc.generation, sequence: 1, os: 'linux', version: '1.0.0',
      }), { accepted: true })
    },
    snapshot: () => Object.fromEntries(tables.map(table =>
      [table, inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()])),
  }
}

function assertRollbackAndRetry(f, action, trigger) {
  const initial = f.control()
  const before = f.snapshot()
  const change = () => f.change(action, initial.revision)
  f.inspect.exec(`CREATE TRIGGER corrupt_control ${trigger}`)
  try {
    assert.throws(change, unavailable)
    assert.deepEqual(f.snapshot(), before)
    assert.deepEqual(f.control(), initial)
  } finally {
    f.inspect.exec('DROP TRIGGER corrupt_control')
  }

  const changed = change()
  assert.equal(changed.suspended, action === 'suspend')
  assert.notEqual(changed.revision, initial.revision)
  assert.deepEqual(changed.events, [
    { action, actor: admin.id, recordedAt: now },
    ...initial.events.slice(0, 19),
  ])
  assert.deepEqual(f.control(), changed)
  const after = f.snapshot()
  assert.deepEqual(after.report_control.map(row => ({ ...row })), [{
    id: pc.id,
    generation: pc.generation,
    suspended: Number(action === 'suspend'),
    revision: (before.report_control[0]?.revision ?? 0) + 1,
  }])
  assert.equal(after.report_control_event.length, before.report_control_event.length + 1)
  assert.deepEqual(after.report_recovery, [])
  return after
}

const alterControl = setter => `
  UPDATE report_control SET ${setter} WHERE id = NEW.id AND generation = NEW.generation;
`
const eventBySequence = setter => `
  UPDATE report_control_event SET ${setter} WHERE sequence = NEW.sequence;
`
const controlFaults = [
  ['flips the stored suspension flag', alterControl('suspended = 1 - NEW.suspended')],
  ['advances the stored revision twice', alterControl('revision = NEW.revision + 1')],
]
const auditFaults = [
  ['changes the audit actor', eventBySequence("actor = 'unexpected'")],
  ['changes the audit action', eventBySequence("action = CASE NEW.action WHEN 'suspend' THEN 'resume' ELSE 'suspend' END")],
  ['changes the audit time', eventBySequence("recorded_at = '2026-05-01T12:00:01.000Z'")],
  ['deletes the audit', 'DELETE FROM report_control_event WHERE sequence = NEW.sequence;'],
  ['duplicates the audit', `
    INSERT INTO report_control_event (binding, action, actor, recorded_at)
    VALUES (NEW.binding, NEW.action, NEW.actor, NEW.recorded_at);
  `],
  ['replaces the audit with identical values', `
    DELETE FROM report_control_event WHERE sequence = NEW.sequence;
    INSERT INTO report_control_event (sequence, binding, action, actor, recorded_at)
    VALUES (NEW.sequence, NEW.binding, NEW.action, NEW.actor, NEW.recorded_at);
  `],
]

for (const [action, operation] of [['suspend', 'INSERT'], ['resume', 'UPDATE']]) {
  const faults = [
    ...controlFaults.map(([label, sql]) => [label, `AFTER ${operation} ON report_control`, sql]),
    ...auditFaults.map(([label, sql]) => [label, 'AFTER INSERT ON report_control_event', sql]),
  ]
  for (const [label, trigger, sql] of faults) {
    test(`${action} rolls back a trigger that ${label}`, t => {
      const f = fixture(t)
      if (action === 'resume') f.change('suspend')
      assertRollbackAndRetry(f, action, `${trigger} BEGIN ${sql} END;`)
    })
  }
}

test('resume preserves the preceding suspension audit', t => {
  const f = fixture(t)
  f.change('suspend')
  assertRollbackAndRetry(f, 'resume', `
    AFTER INSERT ON report_control_event
    BEGIN
      UPDATE report_control_event SET actor = 'unexpected'
      WHERE binding = NEW.binding AND sequence < NEW.sequence;
    END;
  `)
})

test('suspend rolls back control corruption after watch interruption', t => {
  const f = fixture(t)
  f.startWatch()
  const after = assertRollbackAndRetry(f, 'suspend', `
    AFTER INSERT ON report_watch_audit WHEN NEW.state = 'interrupted'
    BEGIN ${alterControl('revision = revision + 1')} END;
  `)
  assert.deepEqual(after.report_watch_audit.map(row => row.state), ['waiting', 'interrupted'])
  assert.equal(after.report_watch[0].state, 'interrupted')
})

test('resume rolls back audit corruption after recording field return', t => {
  const f = fixture(t)
  f.change('suspend')
  const after = assertRollbackAndRetry(f, 'resume', `
    AFTER INSERT ON field_return
    BEGIN
      UPDATE report_control_event SET actor = 'unexpected' WHERE sequence = NEW.control_sequence;
    END;
  `)
  const rounds = after.field_return.filter(row => row.binding !== '')
  assert.deepEqual(rounds.map(row => row.control_sequence), [after.report_control_event.at(-1).sequence])
})

for (const [table, sql] of [
  ['report_control out-of-range revision', `
    UPDATE report_control SET revision = 9007199254740992
    WHERE id = (SELECT id FROM assignment WHERE binding = OLD.binding);
  `],
  ['report_control', `
    UPDATE report_control SET revision = revision + 1
    WHERE id = (SELECT id FROM assignment WHERE binding = OLD.binding);
  `],
  ['report_control_event', `
    UPDATE report_control_event SET actor = 'unexpected'
    WHERE binding = OLD.binding AND action = 'suspend';
  `],
]) {
  test(`suspend rolls back ${table} corruption after deleting recovery evidence`, t => {
    const f = fixture(t)
    f.report()
    f.startWatch()
    assert.equal(f.snapshot().report_recovery.length, 1)
    const after = assertRollbackAndRetry(f, 'suspend', `
      AFTER DELETE ON report_recovery BEGIN ${sql} END;
    `)
    assert.deepEqual(after.report_watch_audit.map(row => row.state), ['waiting', 'interrupted'])
  })
}
