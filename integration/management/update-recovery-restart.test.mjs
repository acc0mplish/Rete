import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openSyntheticUpdateRecovery } from './registry/update-recovery.mjs'
import { updateCampaignId } from './registry/update-preview.mjs'
import { failedUpdateFixture, recoveryPreflight, recoveryReport } from './tests/update-recovery-fixture.mjs'

test('restart preserves handoff, blocks repeat dispatch and accepts newer readback once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-update-recovery-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'recovery.sqlite')
  let fixture, target, handoff
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db)
    target = fixture.targets[0]
    const recovery = openSyntheticUpdateRecovery(db)
    handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.equal(handoff.channel, 'package')
  }
  const report = recoveryReport(handoff, 16)
  {
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
    assert.equal(recovery.begin(fixture.id, target.id, fixture.live(15), 15,
      () => assert.fail('consumed handoff must skip preflight'), true), null)
    assert.equal(recovery.report(fixture.id, target.id, report, 15), false)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  }
  using db = new DatabaseSync(file)
  const recovery = openSyntheticUpdateRecovery(db)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
})

function readRoster(db) {
  const row = db.prepare('SELECT roster FROM main.synthetic_update_campaign WHERE id = ?')
    .get(updateCampaignId)
  assert.ok(row, 'campaign roster missing')
  return row.roster
}

function writeRoster(db, roster) {
  const encoded = typeof roster === 'string' ? roster : JSON.stringify(roster)
  const saved = db.prepare('UPDATE main.synthetic_update_campaign SET roster = ? WHERE id = ?')
    .run(encoded, updateCampaignId)
  assert.equal(saved.changes, 1, 'campaign roster update must affect one row')
}

function alterRoster(db, targetId, action) {
  const original = readRoster(db)
  const rows = JSON.parse(original)
  const index = rows.findIndex(row => row.id === targetId)
  assert.notEqual(index, -1, 'target row not found')
  const before = rows[index]
  const next = action(before)
  assert.ok(next && typeof next === 'object' && !Array.isArray(next), 'roster row mutation must be a row')
  assert.notDeepEqual(next, before, 'roster mutation must change the target row')
  rows[index] = next
  writeRoster(db, rows)
  return original
}

function readAttemptColumn(db, column, attemptId) {
  const row = db.prepare(`SELECT ${column} FROM main.synthetic_update_attempt WHERE id = ?`)
    .get(attemptId)
  assert.ok(row, `attempt ${column} missing`)
  return row[column]
}

function writeAttemptColumn(db, column, attemptId, value) {
  const encoded = typeof value === 'string' ? value : JSON.stringify(value)
  const saved = db.prepare(`UPDATE main.synthetic_update_attempt SET ${column} = ? WHERE id = ?`)
    .run(encoded, attemptId)
  assert.equal(saved.changes, 1, `attempt ${column} update must affect one row`)
}

function quotedSql(value) {
  return `'${String(value).replaceAll("'", "''")}'`
}

function duplicateOutcome(cutoff, targetId) {
  const parsed = JSON.parse(cutoff)
  const original = parsed.outcomes.find(row => row.id === targetId)
  assert.equal(original?.status, 'failure', 'target outcome must be a failure')
  return { ...parsed, outcomes: [...parsed.outcomes, { ...original, status: 'success' }] }
}

function staleOutcome(cutoff, targetId) {
  const parsed = JSON.parse(cutoff)
  const original = parsed.outcomes.find(row => row.id === targetId)
  assert.equal(original?.status, 'failure', 'target outcome must be a failure')
  return {
    ...parsed,
    outcomes: parsed.outcomes.map(row =>
      row.id === targetId ? { ...row, startedAt: 10, observedAt: 10 } : row),
  }
}

const confirmationMutations = [
  ['campaignId', confirmation => ({ ...confirmation, campaignId: 'other-campaign' })],
  ['approval-campaignId', confirmation => ({
    ...confirmation, approval: { ...confirmation.approval, campaignId: 'other-campaign' },
  })],
  ['session', confirmation => ({
    ...confirmation, session: { ...confirmation.session, revision: confirmation.session.revision + 1 },
  })],
  ['approval', confirmation => ({
    ...confirmation, approval: { ...confirmation.approval, revision: confirmation.approval.revision + 1 },
  })],
  ['approvedAt', confirmation => ({ ...confirmation, approvedAt: 12 })],
  ['duplicate-target', confirmation => ({
    ...confirmation,
    targets: [...confirmation.targets, {
      ...confirmation.targets[0], generation: confirmation.targets[0].generation + 1,
    }],
  })],
]

test('restart rejects altered persisted confirmation authority and resumes once restored', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-confirmation-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [label, mutate] of confirmationMutations) {
    const file = join(root, `${label}.sqlite`)
    let fixture, target, other, handoff, original
    {
      using db = new DatabaseSync(file)
      fixture = failedUpdateFixture(db)
      target = fixture.targets[0]
      other = fixture.targets[1]
      const recovery = openSyntheticUpdateRecovery(db)
      handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
        () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
      assert.ok(handoff)
      original = readAttemptColumn(db, 'confirmation', fixture.id)
      const altered = mutate(JSON.parse(original))
      assert.notDeepEqual(altered, JSON.parse(original))
      writeAttemptColumn(db, 'confirmation', fixture.id, altered)
    }
    const report = recoveryReport(handoff, 16)
    {
      using db = new DatabaseSync(file)
      const recovery = openSyntheticUpdateRecovery(db)
      assert.equal(recovery.begin(fixture.id, other.id, fixture.live(15), 15,
        () => recoveryPreflight(fixture.id, other, 'rollforward', 15), true), null)
      assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
      assert.equal(recovery.read(fixture.id, target.id).report, null)
      writeAttemptColumn(db, 'confirmation', fixture.id, original)
    }
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  }
})

test('start rolls back when an insert trigger alters persisted confirmation authority', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-confirmation-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [label, mutate] of confirmationMutations) {
    const file = join(root, `${label}.sqlite`)
    using db = new DatabaseSync(file)
    const fixture = failedUpdateFixture(db)
    const target = fixture.targets[0]
    const original = readAttemptColumn(db, 'confirmation', fixture.id)
    const altered = JSON.stringify(mutate(JSON.parse(original)))
    assert.notEqual(altered, original)
    const recovery = openSyntheticUpdateRecovery(db)
    const start = () => recovery.begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    db.exec(`CREATE TRIGGER alter_confirmation_on_recovery
      AFTER INSERT ON main.synthetic_update_recovery
      BEGIN UPDATE synthetic_update_attempt SET confirmation = ${quotedSql(altered)}
        WHERE id = ${quotedSql(fixture.id)}; END`)
    assert.throws(start, { message: 'update-recovery-journal-unavailable' })
    assert.equal(recovery.read(fixture.id, target.id), undefined)
    assert.equal(readAttemptColumn(db, 'confirmation', fixture.id), original)
    db.exec('DROP TRIGGER main.alter_confirmation_on_recovery')
    const handoff = start()
    assert.ok(handoff)
    const report = recoveryReport(handoff, 16)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  }
})

test('completion rolls back when a report trigger alters persisted confirmation authority', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-confirmation-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [label, mutate] of confirmationMutations) {
    const file = join(root, `${label}.sqlite`)
    using db = new DatabaseSync(file)
    const fixture = failedUpdateFixture(db)
    const target = fixture.targets[0]
    const recovery = openSyntheticUpdateRecovery(db)
    const handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    const original = readAttemptColumn(db, 'confirmation', fixture.id)
    const altered = JSON.stringify(mutate(JSON.parse(original)))
    assert.notEqual(altered, original)
    const report = recoveryReport(handoff, 16)
    db.exec(`CREATE TRIGGER alter_confirmation_on_report
      AFTER UPDATE OF report ON main.synthetic_update_recovery
      BEGIN UPDATE synthetic_update_attempt SET confirmation = ${quotedSql(altered)}
        WHERE id = ${quotedSql(fixture.id)}; END`)
    assert.throws(() => recovery.report(fixture.id, target.id, report, 16),
      { message: 'update-recovery-journal-unavailable' })
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
    assert.equal(readAttemptColumn(db, 'confirmation', fixture.id), original)
    db.exec('DROP TRIGGER main.alter_confirmation_on_report')
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  }
})

test('restart rejects report when a duplicate cutoff outcome follows failure and accepts restored cutoff once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-duplicate-outcome-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'recovery.sqlite')
  let fixture, target, handoff, originalCutoff
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db)
    target = fixture.targets[0]
    handoff = openSyntheticUpdateRecovery(db).begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    originalCutoff = readAttemptColumn(db, 'cutoff', fixture.id)
  }
  const report = recoveryReport(handoff, 16)
  {
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    writeAttemptColumn(db, 'cutoff', fixture.id, duplicateOutcome(originalCutoff, target.id))
    assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
    writeAttemptColumn(db, 'cutoff', fixture.id, originalCutoff)
  }
  using db = new DatabaseSync(file)
  const recovery = openSyntheticUpdateRecovery(db)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('start rolls back when an insert trigger appends a duplicate cutoff outcome after failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-duplicate-outcome-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'recovery.sqlite'))
  const fixture = failedUpdateFixture(db)
  const target = fixture.targets[0]
  const originalCutoff = readAttemptColumn(db, 'cutoff', fixture.id)
  const altered = JSON.stringify(duplicateOutcome(originalCutoff, target.id))
  const recovery = openSyntheticUpdateRecovery(db)
  const start = () => recovery.begin(fixture.id, target.id, fixture.live(14), 14,
    () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
  db.exec(`CREATE TRIGGER duplicate_outcome_on_recovery
    AFTER INSERT ON main.synthetic_update_recovery
    BEGIN UPDATE synthetic_update_attempt SET cutoff = ${quotedSql(altered)}
      WHERE id = ${quotedSql(fixture.id)}; END`)
  assert.throws(start, { message: 'update-recovery-journal-unavailable' })
  assert.equal(recovery.read(fixture.id, target.id), undefined)
  assert.equal(readAttemptColumn(db, 'cutoff', fixture.id), originalCutoff)
  db.exec('DROP TRIGGER main.duplicate_outcome_on_recovery')
  const handoff = start()
  assert.ok(handoff)
  const report = recoveryReport(handoff, 16)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('completion rolls back when a report trigger appends a duplicate cutoff outcome after failure', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-duplicate-outcome-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'recovery.sqlite'))
  const fixture = failedUpdateFixture(db)
  const target = fixture.targets[0]
  const recovery = openSyntheticUpdateRecovery(db)
  const handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
    () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
  assert.ok(handoff)
  const originalCutoff = readAttemptColumn(db, 'cutoff', fixture.id)
  const altered = JSON.stringify(duplicateOutcome(originalCutoff, target.id))
  const report = recoveryReport(handoff, 16)
  db.exec(`CREATE TRIGGER duplicate_outcome_on_report
    AFTER UPDATE OF report ON main.synthetic_update_recovery
    BEGIN UPDATE synthetic_update_attempt SET cutoff = ${quotedSql(altered)}
      WHERE id = ${quotedSql(fixture.id)}; END`)
  assert.throws(() => recovery.report(fixture.id, target.id, report, 16),
    { message: 'update-recovery-journal-unavailable' })
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
  assert.equal(readAttemptColumn(db, 'cutoff', fixture.id), originalCutoff)
  const saved = db.prepare(`SELECT handoff, report FROM main.synthetic_update_recovery
    WHERE attempt_id = ? AND target_id = ?`).get(fixture.id, target.id)
  assert.deepEqual({ ...saved }, { handoff: JSON.stringify(handoff), report: null })
  db.exec('DROP TRIGGER main.duplicate_outcome_on_report')
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('restart rejects report when a persisted outcome predates the recheck and accepts restored cutoff once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-stale-outcome-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'recovery.sqlite')
  let fixture, target, handoff, originalCutoff
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db)
    target = fixture.targets[0]
    handoff = openSyntheticUpdateRecovery(db).begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    originalCutoff = readAttemptColumn(db, 'cutoff', fixture.id)
  }
  const report = recoveryReport(handoff, 16)
  {
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    writeAttemptColumn(db, 'cutoff', fixture.id, staleOutcome(originalCutoff, target.id))
    assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
    writeAttemptColumn(db, 'cutoff', fixture.id, originalCutoff)
  }
  using db = new DatabaseSync(file)
  const recovery = openSyntheticUpdateRecovery(db)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('start rolls back when an insert trigger makes a cutoff outcome predate the recheck', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-stale-outcome-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'recovery.sqlite'))
  const fixture = failedUpdateFixture(db)
  const target = fixture.targets[0]
  const originalCutoff = readAttemptColumn(db, 'cutoff', fixture.id)
  const altered = JSON.stringify(staleOutcome(originalCutoff, target.id))
  const recovery = openSyntheticUpdateRecovery(db)
  const start = () => recovery.begin(fixture.id, target.id, fixture.live(14), 14,
    () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
  db.exec(`CREATE TRIGGER stale_outcome_on_recovery
    AFTER INSERT ON main.synthetic_update_recovery
    BEGIN UPDATE synthetic_update_attempt SET cutoff = ${quotedSql(altered)}
      WHERE id = ${quotedSql(fixture.id)}; END`)
  assert.throws(start, { message: 'update-recovery-journal-unavailable' })
  assert.equal(recovery.read(fixture.id, target.id), undefined)
  assert.equal(readAttemptColumn(db, 'cutoff', fixture.id), originalCutoff)
  db.exec('DROP TRIGGER main.stale_outcome_on_recovery')
  const handoff = start()
  assert.ok(handoff)
  const report = recoveryReport(handoff, 16)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('completion rolls back when a report trigger makes a cutoff outcome predate the recheck', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-stale-outcome-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'recovery.sqlite'))
  const fixture = failedUpdateFixture(db)
  const target = fixture.targets[0]
  const recovery = openSyntheticUpdateRecovery(db)
  const handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
    () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
  assert.ok(handoff)
  const originalCutoff = readAttemptColumn(db, 'cutoff', fixture.id)
  const altered = JSON.stringify(staleOutcome(originalCutoff, target.id))
  const report = recoveryReport(handoff, 16)
  db.exec(`CREATE TRIGGER stale_outcome_on_report
    AFTER UPDATE OF report ON main.synthetic_update_recovery
    BEGIN UPDATE synthetic_update_attempt SET cutoff = ${quotedSql(altered)}
      WHERE id = ${quotedSql(fixture.id)}; END`)
  assert.throws(() => recovery.report(fixture.id, target.id, report, 16),
    { message: 'update-recovery-journal-unavailable' })
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
  assert.equal(readAttemptColumn(db, 'cutoff', fixture.id), originalCutoff)
  const saved = db.prepare(`SELECT handoff, report FROM main.synthetic_update_recovery
    WHERE attempt_id = ? AND target_id = ?`).get(fixture.id, target.id)
  assert.deepEqual({ ...saved }, { handoff: JSON.stringify(handoff), report: null })
  db.exec('DROP TRIGGER main.stale_outcome_on_report')
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('restart rejects healthy report after decommission, replacement or reroute and accepts restored roster once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-roster-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [label, mutate] of [
    ['unchanged', null],
    ['decommissioned', row => ({ ...row, stage: null })],
    ['replaced', row => ({ ...row, generation: row.generation + 1 })],
    ['rerouted', row => ({ ...row, signature: `${row.signature}-rerouted` })],
  ]) {
    const file = join(root, `${label}.sqlite`)
    let fixture, target, handoff
    {
      using db = new DatabaseSync(file)
      fixture = failedUpdateFixture(db)
      target = fixture.targets[0]
      handoff = openSyntheticUpdateRecovery(db).begin(fixture.id, target.id, fixture.live(14), 14,
        () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
      assert.ok(handoff)
    }
    {
      using db = new DatabaseSync(file)
      const recovery = openSyntheticUpdateRecovery(db)
      if (mutate) {
        const original = alterRoster(db, target.id, mutate)
        assert.equal(recovery.report(fixture.id, target.id, recoveryReport(handoff, 16), 16), false)
        assert.equal(recovery.read(fixture.id, target.id).report, null)
        writeRoster(db, original)
      }
    }
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    const report = recoveryReport(handoff, 16)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  }
})

test('restart safely rejects report with missing or corrupt roster and accepts restored roster once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-roster-bad-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const [label, breakRoster] of [
    ['missing', (db, original) => {
      const removed = db.prepare('DELETE FROM main.synthetic_update_campaign WHERE id = ?')
        .run(updateCampaignId)
      assert.equal(removed.changes, 1)
      return () => {
        const restored = db.prepare('INSERT INTO main.synthetic_update_campaign VALUES (?, ?)')
          .run(updateCampaignId, original)
        assert.equal(restored.changes, 1)
      }
    }],
    ['corrupt', (db, original) => {
      writeRoster(db, '{not-json')
      return () => writeRoster(db, original)
    }],
  ]) {
    const file = join(root, `${label}.sqlite`)
    let fixture, target, handoff
    {
      using db = new DatabaseSync(file)
      fixture = failedUpdateFixture(db)
      target = fixture.targets[0]
      handoff = openSyntheticUpdateRecovery(db).begin(fixture.id, target.id, fixture.live(14), 14,
        () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
      assert.ok(handoff)
    }
    {
      using db = new DatabaseSync(file)
      const recovery = openSyntheticUpdateRecovery(db)
      const restore = breakRoster(db, readRoster(db))
      assert.equal(recovery.report(fixture.id, target.id, recoveryReport(handoff, 16), 16), false)
      assert.equal(recovery.read(fixture.id, target.id).report, null)
      restore()
    }
    using db = new DatabaseSync(file)
    const recovery = openSyntheticUpdateRecovery(db)
    const report = recoveryReport(handoff, 16)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
    assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
    assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
  }
})

test('restart refuses to seed a replacement roster when deleted after handoff and restores report once', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-roster-deleted-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  const file = join(root, 'recovery.sqlite')
  let fixture, target, handoff, originalRoster
  {
    using db = new DatabaseSync(file)
    fixture = failedUpdateFixture(db)
    target = fixture.targets[0]
    originalRoster = readRoster(db)
    handoff = openSyntheticUpdateRecovery(db).begin(fixture.id, target.id, fixture.live(14), 14,
      () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
    assert.ok(handoff)
    const removed = db.prepare('DELETE FROM main.synthetic_update_campaign WHERE id = ?')
      .run(updateCampaignId)
    assert.equal(removed.changes, 1)
  }
  const report = recoveryReport(handoff, 16)
  {
    using db = new DatabaseSync(file)
    assert.throws(() => openSyntheticUpdateRecovery(db), { message: 'update-roster-unavailable' })
    assert.equal(db.prepare('SELECT 1 FROM main.synthetic_update_campaign WHERE id = ?')
      .get(updateCampaignId), undefined)
    const saved = db.prepare(`SELECT handoff, report FROM main.synthetic_update_recovery
      WHERE attempt_id = ? AND target_id = ?`).get(fixture.id, target.id)
    assert.deepEqual({ ...saved }, { handoff: JSON.stringify(handoff), report: null })
    const restored = db.prepare('INSERT INTO main.synthetic_update_campaign VALUES (?, ?)')
      .run(updateCampaignId, originalRoster)
    assert.equal(restored.changes, 1)
  }
  using db = new DatabaseSync(file)
  const recovery = openSyntheticUpdateRecovery(db)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), false)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('restart enforces saved approval on dispatch and confirmation', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-expiry-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  for (const deleted of [false, true]) {
    const file = join(root, String(deleted) + '.sqlite')
    let fixture, handoff
    {
      using db = new DatabaseSync(file)
      fixture = failedUpdateFixture(db, deleted ? 30 : 16)
      const { id, targets: [first], live } = fixture
      handoff = openSyntheticUpdateRecovery(db).begin(id, first.id, live(14), 14,
        () => recoveryPreflight(id, first, 'rollback', 14), true)
      assert.ok(handoff)
      if (deleted) db.prepare('DELETE FROM synthetic_update_expiry WHERE id = ?').run(id)
    }
    using db = new DatabaseSync(file)
    const { id, targets: [first, second], live } = fixture
    const recovery = openSyntheticUpdateRecovery(db)
    assert.equal(recovery.begin(id, second.id, live(16), 16,
      () => recoveryPreflight(id, second, 'rollforward', 16)), null)
    assert.equal(recovery.report(id, first.id, recoveryReport(handoff, 15), 16), false)
    assert.equal(recovery.read(id, first.id).report, null)
  }
})

test('start rolls back when an insert trigger invalidates the roster', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-start-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'recovery.sqlite'))
  const fixture = failedUpdateFixture(db)
  const target = fixture.targets[0]
  const original = readRoster(db)
  const recovery = openSyntheticUpdateRecovery(db)
  const start = () => recovery.begin(fixture.id, target.id, fixture.live(14), 14,
    () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
  db.exec(`CREATE TRIGGER change_roster_on_recovery
    AFTER INSERT ON main.synthetic_update_recovery
    BEGIN UPDATE synthetic_update_campaign SET roster = '[]'; END`)
  assert.throws(start, { message: 'update-recovery-journal-unavailable' })
  assert.equal(recovery.read(fixture.id, target.id), undefined)
  assert.equal(readRoster(db), original)
  db.exec('DROP TRIGGER main.change_roster_on_recovery')
  const handoff = start()
  assert.ok(handoff)
  const report = recoveryReport(handoff, 16)
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})

test('completion rolls back when a report trigger invalidates the roster', t => {
  const root = mkdtempSync(join(tmpdir(), 'rete-recovery-trigger-report-'))
  t.after(() => rmSync(root, { recursive: true, force: true }))
  using db = new DatabaseSync(join(root, 'recovery.sqlite'))
  const fixture = failedUpdateFixture(db)
  const target = fixture.targets[0]
  const recovery = openSyntheticUpdateRecovery(db)
  const handoff = recovery.begin(fixture.id, target.id, fixture.live(14), 14,
    () => recoveryPreflight(fixture.id, target, 'rollforward', 14), true)
  assert.ok(handoff)
  const original = readRoster(db)
  const report = recoveryReport(handoff, 16)
  db.exec(`CREATE TRIGGER change_roster_on_report
    AFTER UPDATE OF report ON main.synthetic_update_recovery
    BEGIN UPDATE synthetic_update_campaign SET roster = '[]'; END`)
  assert.throws(() => recovery.report(fixture.id, target.id, report, 16),
    { message: 'update-recovery-journal-unavailable' })
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report: null })
  assert.equal(readRoster(db), original)
  db.exec('DROP TRIGGER main.change_roster_on_report')
  assert.equal(recovery.report(fixture.id, target.id, report, 16), true)
  assert.deepEqual(recovery.read(fixture.id, target.id), { handoff, report })
})
