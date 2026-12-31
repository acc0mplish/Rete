import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import {
  openSyntheticUpdateRecovery, readRecoveryHistory,
} from '../registry/update-recovery.mjs'
import { updateCampaignId } from '../registry/update-preview.mjs'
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

function writeAttempt(db, attemptId, change) {
  const saved = db.prepare(`SELECT confirmation, cutoff FROM main.synthetic_update_attempt
    WHERE id = ?`).get(attemptId)
  const next = change({ confirmation: JSON.parse(saved.confirmation), cutoff: JSON.parse(saved.cutoff) })
  const written = db.prepare(`UPDATE main.synthetic_update_attempt SET confirmation = ?, cutoff = ?
    WHERE id = ?`).run(encode(next.confirmation), encode(next.cutoff), attemptId)
  assert.equal(written.changes, 1)
  return () => {
    const restored = db.prepare(`UPDATE main.synthetic_update_attempt SET confirmation = ?, cutoff = ?
      WHERE id = ?`).run(saved.confirmation, saved.cutoff, attemptId)
    assert.equal(restored.changes, 1)
  }
}

test('historical recovery lookup reads after roster deletion without reseeding it', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-history-roster-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'history.sqlite')
  let fixture, target, handoff, report
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db)
    target = fixture.targets[0]
    const recovery = openSyntheticUpdateRecovery(db)
    handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    assert.deepEqual(readRecoveryHistory(db, fixture.id, target.id),
      { handoff, report: null })
    report = recoveryReport(handoff, 16)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.equal(db.prepare('DELETE FROM main.synthetic_update_campaign WHERE id = ?')
      .run(updateCampaignId).changes, 1)
  }
  using db = new DatabaseSync(file)
  assert.throws(() => openSyntheticUpdateRecovery(db), { message: 'update-roster-unavailable' })
  assert.equal(db.prepare('SELECT 1 FROM main.synthetic_update_campaign WHERE id = ?')
    .get(updateCampaignId), undefined)
  assert.deepEqual(readRecoveryHistory(db, fixture.id, target.id), { handoff, report })
  assert.equal(db.prepare('SELECT 1 FROM main.synthetic_update_campaign WHERE id = ?')
    .get(updateCampaignId), undefined)
})

test('historical recovery lookup rejects mismatched or ambiguous persisted confirmations', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-history-confirmation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'history.sqlite')
  let fixture, target, handoff, report
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db)
    target = fixture.targets[0]
    const recovery = openSyntheticUpdateRecovery(db)
    handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    report = recoveryReport(handoff, 16)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  }
  const mutations = [
    ['confirmation-id', ({ confirmation }) => { confirmation.id = 'stage-other' }],
    ['target-policy', ({ confirmation }) => {
      confirmation.targets.find(entry => entry.id === target.id).profile = 'other'
    }],
    ['target-generation', ({ confirmation }) => {
      confirmation.targets.find(entry => entry.id === target.id).generation += 1
    }],
    ['target-duplicate', ({ confirmation }) => {
      const entry = confirmation.targets.find(item => item.id === target.id)
      confirmation.targets = [...confirmation.targets, { ...entry }]
    }],
    ['target-missing', ({ confirmation }) => {
      confirmation.targets = confirmation.targets.filter(entry => entry.id !== target.id)
    }],
    ['cutoff-at', ({ cutoff }) => { cutoff.at -= 1 }],
    ['outcome-success', ({ cutoff }) => {
      cutoff.outcomes.find(entry => entry.id === target.id).status = 'success'
      cutoff.counts.failure -= 1
      cutoff.counts.success += 1
    }],
    ['outcome-duplicate', ({ cutoff }) => {
      const entry = cutoff.outcomes.find(item => item.id === target.id)
      cutoff.outcomes = [...cutoff.outcomes, { ...entry }]
    }],
    ['confirmation-campaign-id', ({ confirmation }) => {
      confirmation.campaignId = 'campaign-other'
    }],
    ['approval-campaign-id', ({ confirmation }) => {
      confirmation.approval.campaignId = 'campaign-other'
    }],
    ['confirmation-stage', ({ confirmation }) => {
      confirmation.stage += 1
    }],
    ['confirmation-parent-id', ({ confirmation }) => {
      confirmation.parentId = 'stage-other'
    }],
    ['confirmation-approved-at', ({ confirmation }) => {
      confirmation.approvedAt = 'not-a-time'
    }],
  ]
  for (const [label, mutate] of mutations) {
    {
      using db = new DatabaseSync(file)
      const restore = writeAttempt(db, fixture.id, current => {
        mutate(current)
        return current
      })
      assert.throws(() => readRecoveryHistory(db, fixture.id, target.id),
        { message: 'update-recovery-journal-unavailable' }, label)
      restore()
      assert.deepEqual(readRecoveryHistory(db, fixture.id, target.id), { handoff, report })
    }
  }
  {
    using db = new DatabaseSync(file)
    const saved = db.prepare(`SELECT confirmation FROM main.synthetic_update_attempt WHERE id = ?`)
      .get(fixture.id)
    for (const text of ['{broken', saved.confirmation.replace('{',
      `{"id":${JSON.stringify(fixture.id)},`)]) {
      db.prepare('UPDATE main.synthetic_update_attempt SET confirmation = ? WHERE id = ?')
        .run(text, fixture.id)
      assert.throws(() => readRecoveryHistory(db, fixture.id, target.id),
        { message: 'update-recovery-journal-unavailable' })
      db.prepare('UPDATE main.synthetic_update_attempt SET confirmation = ? WHERE id = ?')
        .run(saved.confirmation, fixture.id)
    }
    assert.deepEqual(readRecoveryHistory(db, fixture.id, target.id), { handoff, report })
  }
})

test('historical recovery lookup is a pure SELECT and never seeds tables', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-history-empty-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'empty.sqlite'))
  assert.equal(readRecoveryHistory(db, 'stage-1', 'missing-target'), undefined)
  for (const name of [
    'synthetic_update_recovery', 'synthetic_update_attempt', 'synthetic_update_campaign',
  ]) {
    assert.equal(db.prepare(`SELECT 1 FROM main.sqlite_master WHERE type = 'table' AND name = ?`)
      .get(name), undefined)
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
