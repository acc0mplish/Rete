import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const device = { id: 'pc1', site: 'a', generation: 1, fingerprint: 'a'.repeat(64), name: 'Office PC' }
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const start = Date.parse('2026-01-01T00:00:00.000Z')
const features = { profile: 'full', modules: { terminal: 'available' } }
const frontendBuild = { profile: 'full', terminal: true, clipboard: false }
const evidence = {
  features,
  preflight: { arch: 'arm64', requiredMiB: 128, space: 'enough',
    session: 'wayland', capture: 'approval-required', input: 'unknown' },
  policyObservation: { terminal: { version: 7, local: 'allow', effective: 'approval_required' } },
}
const changedEvidence = { ...evidence, features: { ...features, modules: { terminal: 'policy-blocked' } } }
const buildEvidence = { preflight: evidence.preflight, policyObservation: evidence.policyObservation, frontendBuild }
const evidenceTables = ['report_features', 'report_frontend_build', 'report_preflight', 'report_policy_observation']
const observedTables = [
  'installation', 'report_history', ...evidenceTables, 'report_recovery', 'report_watch', 'report_watch_audit',
]
const stale = { status: 409, code: 'invalid-sequence' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-report-atomicity-'))
  let registry
  let inspect
  t.after(() => {
    inspect?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const db = join(directory, 'registry.sqlite')
  registry = createRegistry({
    db, devices: [device], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: device.site, label: 'Site A' }], members: [admin],
  })
  inspect = new DatabaseSync(db)
  return {
    inspect,
    submit(sequence, optional) {
      return registry.report(device.fingerprint, {
        id: device.id, generation: device.generation, sequence, os: 'linux', version: `1.0.${sequence}`, ...optional,
      })
    },
    watch: () => registry.reportWatch(admin, device.id).watch,
    startWatch() {
      const { revision } = registry.reportWatch(admin, device.id)
      registry.reportWatch(admin, device.id, {
        action: 'start', revision, operationId: '12345678-abcd-4abc-8abc-123456789001',
      })
    },
    detail: () => registry.detail(admin, device.id).device,
    rows: table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all(),
  }
}

function snapshot(f) {
  return {
    rows: Object.fromEntries(observedTables.map(table => [table, f.rows(table)])),
    detail: f.detail(),
    watch: f.watch(),
  }
}

function exerciseRollback(t, inject, optional = changedEvidence, error = Error) {
  const f = fixture(t)
  for (let sequence = 1; sequence <= 20; sequence++) {
    assert.deepEqual(f.submit(sequence, evidence), { accepted: true })
  }
  t.mock.timers.setTime(start + 180_001)
  f.startWatch()
  const before = snapshot(f)
  assert.equal(before.watch.state, 'waiting')
  assert.equal(before.rows.report_history.length, 20)
  assert.deepEqual(before.detail.featureHistory, before.detail.recentReports.map(({ sequence }) => ({
    sequence, modules: features.modules,
  })))
  assert.equal(before.rows.report_recovery[0].sequence, 20)
  assert.deepEqual(before.rows.report_watch_audit.map(row => row.state), ['waiting'])
  inject(f.inspect)

  assert.throws(() => f.submit(21, optional), error)
  assert.deepEqual(snapshot(f), before)

  f.inspect.exec('DROP TRIGGER reject_report_write')
  assert.deepEqual(f.submit(21, optional), { accepted: true })
  const after = snapshot(f)
  assert.equal(after.rows.installation[0].sequence, 21)
  assert.equal(after.detail.version, '1.0.21')
  assert.deepEqual(after.detail.recentReports.map(row => row.sequence),
    Array.from({ length: 20 }, (_, index) => 21 - index))
  assert.equal(after.rows.report_history.length, 20)
  const latestModules = optional.features?.modules
  assert.equal(after.rows.report_history.at(-1).feature_modules,
    latestModules ? JSON.stringify(latestModules) : null)
  assert.deepEqual(after.detail.featureHistory, [
    ...(latestModules ? [{ sequence: 21, modules: latestModules }] : []),
    ...before.detail.featureHistory.slice(0, 19),
  ])
  assert.equal(after.rows.report_recovery[0].sequence, 21)
  assert.equal(after.detail.reportRecovery.phase, 'observing')
  assert.equal(after.watch.state, 'received')
  assert.equal(after.watch.sequence, 21)
  assert.deepEqual(after.rows.report_watch_audit.map(row => [row.state, row.sequence]),
    [['waiting', null], ['received', 21]])
  assert.deepEqual(evidenceTables.map(table => after.rows[table].map(row => row.sequence)),
    optional === buildEvidence ? [[], [21], [21], [21]] : [[21], [], [21], [21]])
  assert.throws(() => f.submit(21, evidence), stale)
  assert.deepEqual(snapshot(f), after)
}

for (const [operation, table] of [
  ['UPDATE', 'installation'],
  ['INSERT', 'report_history'],
  ['DELETE', 'report_history'],
  ['INSERT', 'report_features'],
  ['INSERT', 'report_frontend_build'],
  ['INSERT', 'report_preflight'],
  ['INSERT', 'report_policy_observation'],
  ['INSERT', 'report_recovery'],
  ['UPDATE', 'report_watch'],
  ['INSERT', 'report_watch_audit'],
]) {
  test(`ignored ${operation} on ${table} rolls back report acceptance`, t => {
    exerciseRollback(t, db => db.exec(`
      CREATE TRIGGER reject_report_write BEFORE ${operation} ON ${table}
      BEGIN SELECT RAISE(IGNORE); END;
    `), table === 'report_frontend_build' ? buildEvidence : changedEvidence)
  })
}

function deferredViolation(triggerEvent) {
  return db => db.exec(`
    CREATE TABLE report_test_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE report_test_child (
      parent_id INTEGER REFERENCES report_test_parent(id) DEFERRABLE INITIALLY DEFERRED
    );
    CREATE TRIGGER reject_report_write AFTER ${triggerEvent}
    BEGIN INSERT INTO report_test_child VALUES (1); END;
  `)
}

test('deferred foreign key violation at commit rolls back report acceptance', t => {
  // Keep the extra write outside the watch write count so SQLite fails at COMMIT.
  exerciseRollback(t, deferredViolation('UPDATE OF sequence ON installation'),
    changedEvidence, { code: 'ERR_SQLITE_ERROR', errcode: 787 })
})

test('extra watch audit trigger write rolls back report acceptance with 503 and permits retry', t => {
  exerciseRollback(t, deferredViolation('INSERT ON report_watch_audit'),
    changedEvidence, { status: 503, code: 'unavailable' })
})

test('omitted evidence clears prior rows and permits deletion when already absent', t => {
  const f = fixture(t)
  for (const [sequence, optional] of [[1, evidence], [2, buildEvidence], [3, evidence], [4], [5]]) {
    assert.deepEqual(f.submit(sequence, optional), { accepted: true })
    const expected = sequence >= 4 ? [0, 0, 0, 0] : [Number(sequence !== 2), Number(sequence === 2), 1, 1]
    assert.deepEqual(evidenceTables.map(table => f.rows(table).length), expected)
  }
})
