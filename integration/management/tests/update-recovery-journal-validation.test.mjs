import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openSyntheticUpdateRecovery } from '../registry/update-recovery.mjs'
import { failedUpdateFixture, recoveryPreflight, recoveryReport } from './update-recovery-fixture.mjs'

function row(db, attemptId, targetId) {
  return db.prepare(`SELECT handoff, report FROM main.synthetic_update_recovery
    WHERE attempt_id = ? AND target_id = ?`).get(attemptId, targetId)
}

function encode(value) {
  return value !== null && typeof value === 'object' ? JSON.stringify(value) : value
}

function write(db, attemptId, targetId, handoff, report) {
  const saved = db.prepare(`UPDATE main.synthetic_update_recovery SET handoff = ?, report = ?
    WHERE attempt_id = ? AND target_id = ?`)
    .run(encode(handoff), encode(report), attemptId, targetId)
  assert.equal(saved.changes, 1)
}

const mutations = [
  ['handoff-not-json', (handoff) => ({ handoff: '{broken', report: null })],
  ['handoff-duplicate-key', (handoff) => ({
    handoff: JSON.stringify(handoff).replace('{',
      `{"attemptId":${JSON.stringify(handoff.attemptId)},`), report: null,
  })],
  ['handoff-not-object', (handoff) => ({ handoff: '[]', report: null })],
  ['handoff-null-text', (handoff) => ({ handoff: 'null', report: null })],
  ['handoff-missing-field', (handoff) => {
    const value = { ...handoff }
    delete value.startedAt
    return { handoff: JSON.stringify(value), report: null }
  }],
  ['handoff-extra-field', (handoff) => ({
    handoff: JSON.stringify({ ...handoff, injected: true }), report: null,
  })],
  ['handoff-target-mismatch', (handoff) => ({
    handoff: JSON.stringify({ ...handoff, targetId: 'other-target' }), report: null,
  })],
  ['handoff-direction-version', (handoff) => ({
    handoff: JSON.stringify({ ...handoff, version: '1' }), report: null,
  })],
  ['handoff-window', (handoff) => ({
    handoff: JSON.stringify({ ...handoff, validUntil: handoff.expiresAt + 1 }), report: null,
  })],
  ['handoff-policy-value', (handoff) => {
    const policy = { ...handoff.policy }
    const [key] = Object.keys(policy)
    policy[key] = `${policy[key]}-altered`
    return { handoff: JSON.stringify({ ...handoff, policy }), report: null }
  }],
  ['handoff-generation', (handoff) => ({
    handoff: JSON.stringify({ ...handoff, generation: handoff.generation + 1 }), report: null,
  })],
  ['handoff-cutoff', (handoff) => ({
    handoff: JSON.stringify({ ...handoff, cutoffAt: handoff.cutoffAt - 1 }), report: null,
  })],
  ['report-not-json', (handoff, report) => ({ handoff, report: '{broken' })],
  ['report-duplicate-key', (handoff, report) => ({
    handoff, report: JSON.stringify(report).replace('{',
      `{"attemptId":${JSON.stringify(report.attemptId)},`),
  })],
  ['report-not-object', (handoff) => ({ handoff, report: '"healthy"' })],
  ['report-null-text', (handoff) => ({ handoff, report: 'null' })],
  ['report-status', (handoff, report) => ({
    handoff, report: JSON.stringify({ ...report, status: 'degraded' }),
  })],
  ['report-marker', (handoff, report) => ({
    handoff, report: JSON.stringify({ ...report, marker: 'wrong marker\n' }),
  })],
  ['report-generation', (handoff, report) => ({
    handoff, report: JSON.stringify({ ...report, generation: report.generation + 1 }),
  })],
  ['report-stale-observation', (handoff, report) => ({
    handoff, report: JSON.stringify({ ...report, observedAt: report.startedAt }),
  })],
  ['report-extra-field', (handoff, report) => ({
    handoff, report: JSON.stringify({ ...report, injected: true }),
  })],
]

test('restart rejects corrupt, malformed or inconsistent recovery records and restores them once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-journal-validation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [label, mutate] of mutations) {
    const file = join(root, `${label}.sqlite`)
    let fixture, target, handoff
    {
      using db = new DatabaseSync(file)
      fixture = failedUpdateFixture(db)
      target = fixture.targets[0]
      handoff = openSyntheticUpdateRecovery(db).begin(fixture.id, target.id, fixture.live(14), 14,
        () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
      assert.ok(handoff)
      const saved = row(db, fixture.id, target.id)
      assert.equal(saved.report, null)
    }
    const report = recoveryReport(handoff, 16)
    {
      using db = new DatabaseSync(file)
      const original = row(db, fixture.id, target.id)
      assert.deepEqual({ ...original }, { handoff: JSON.stringify(handoff), report: null })
      const altered = mutate(JSON.parse(original.handoff), report)
      assert.notDeepEqual(altered, { handoff: original.handoff, report: null })
      write(db, fixture.id, target.id, altered.handoff, altered.report)
      const recovery = openSyntheticUpdateRecovery(db)
      assert.throws(() => recovery.read(fixture.id, target.id),
        { message: 'update-recovery-journal-unavailable' })
      assert.equal(recovery.begin(fixture.id, target.id, fixture.live(15), 15,
        () => assert.fail('invalid record must not rerun preflight'), true), null)
      assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
      write(db, fixture.id, target.id, original.handoff, original.report)
    }
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  }
})

test('restart preserves a completed recovery report after approval authority expires', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-journal-history-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'history.sqlite')
  let fixture, target, handoff, report
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db, 16)
    target = fixture.targets[0]
    const recovery = openSyntheticUpdateRecovery(db)
    handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    assert.equal(handoff.validUntil, 16)
    report = recoveryReport(handoff, 15)
    assert.equal(recovery.report(fixture.id, target.id, report, 15), true)
  }
  using db = new DatabaseSync(file)
  const recovery = openSyntheticUpdateRecovery(db)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  assert.equal(recovery.begin(fixture.id, fixture.targets[1].id, fixture.live(20), 20,
    () => assert.fail('expired approval authority must not begin recovery'), true), null)
})
