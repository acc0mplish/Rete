import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openSyntheticUpdateCampaign } from './registry/update-decision.mjs'
import { syntheticUpdateAuthority, updateConfirmation } from './registry/update-binding.mjs'
import { updateTarget } from './registry/update-preview.mjs'
import { trustedUpdatePreflight } from './tests/update-execution-evidence.mjs'

test('only a new live recheck can expand after reopening', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-update-binding-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const mode of ['absent', 'missing-time', 'stale', 'equal', 'ignored', 'aborted', 'fresh']) {
    const file = join(directory, mode + '.sqlite')
    const db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    const plan = campaign.preview(1)
    const confirmation = updateConfirmation(plan, 10)
    const targets = campaign.roster().filter(device => device.stage !== null).map(updateTarget)
    const live = checkedAt => ({ ...syntheticUpdateAuthority(), targets, checkedAt })
    const id = campaign.approve(1, null, confirmation, live(10), 10)
    if (mode !== 'absent') {
      if (['ignored', 'aborted'].includes(mode)) {
        assert.equal(campaign.recheck(id, confirmation, live(11), 11), true)
        db.exec(`CREATE TRIGGER ignore_rejection BEFORE INSERT ON synthetic_update_rejection
          BEGIN SELECT RAISE(${mode === 'aborted' ? "ABORT, 'denied'" : 'IGNORE'}); END`)
      }
      const now = mode === 'equal' ? 10 : ['ignored', 'aborted'].includes(mode) ? 12 : 11
      const snapshot = live(mode === 'stale' ? 10 : now)
      if (['ignored', 'aborted'].includes(mode)) snapshot.approval.active = false
      if (mode === 'missing-time') delete snapshot.checkedAt
      const check = () => campaign.recheck(id, confirmation, snapshot, now)
      if (mode === 'aborted') assert.throws(check, /denied/)
      else if (mode === 'ignored') assert.throws(check, /update-rejection-unavailable/)
      else assert.equal(check(), mode === 'fresh')
      if (['ignored', 'aborted'].includes(mode)) db.exec('DROP TRIGGER ignore_rejection')
    }
    db.close()
    using restored = new DatabaseSync(file)
    const reopened = openSyntheticUpdateCampaign(restored)
    if (['ignored', 'aborted'].includes(mode)) {
      const row = restored.prepare('SELECT checked_at FROM synthetic_update_recheck WHERE id = ?').get(id)
      assert.ok(!row || row.checked_at < 0)
    }
    if (mode === 'fresh') assert.equal(reopened.recheck(id, confirmation, live(12), 12), true)
    if (!['absent', 'fresh'].includes(mode)) {
      assert.equal(reopened.recheck(id, confirmation, live(13), 13), false)
    }
    const reports = plan.targets.map(binding => ({ id: binding.id, attemptId: id, binding,
      status: 'success', startedAt: 12, observedAt: 13 }))
    const result = reopened.cutoff(id, confirmation, live(13), reports, 13,
      trustedUpdatePreflight(confirmation, 13))
    assert.equal(result.decision, mode === 'fresh' ? 'expand' : 'stop')
    assert.equal(result.retryable, false)
    if (mode !== 'fresh') assert.throws(() => reopened.preview(2), /update-stage-locked/)
  }
})

test('exact confirmation and fresh synthetic authority bind every original candidate', () => {
  using db = new DatabaseSync(':memory:')
  const campaign = openSyntheticUpdateCampaign(db)
  const plan = campaign.preview(1)
  const confirmation = updateConfirmation(plan, 10)
  const targets = campaign.roster().filter(device => device.stage !== null).map(updateTarget)
  const live = { ...syntheticUpdateAuthority(), checkedAt: 10, targets }
  for (const changed of [
    { ...confirmation, id: 'another-attempt' },
    { ...confirmation, parentId: 'another-parent' },
    { ...confirmation, approvedAt: 9 },
    { ...confirmation, targets: [...confirmation.targets].reverse() },
    { ...confirmation, approval: { ...confirmation.approval, revision: 2 } },
  ]) {
    assert.throws(() => campaign.approve(1, null, changed, live, 10), /update-confirmation-denied/)
  }
  const id = campaign.approve(1, null, confirmation, live, 10)
  assert.equal(campaign.recheck(id, confirmation, { ...live, checkedAt: 11 }, 11), true)
  const now = 11
  for (const change of [
    { session: { ...live.session, revision: 2 } },
    { approval: { ...live.approval, active: false } },
    { targets: targets.slice(0, -1) },
    { targets: [...targets, targets[0]] },
    ...Object.entries({ generation: 2, signature: 'other', profile: 'other', target: 'other', version: 'other' })
      .map(([key, value]) => ({ targets: [...targets.slice(0, -1), { ...targets.at(-1), [key]: value }] })),
  ]) {
    assert.equal(campaign.recheck(id, confirmation, { ...live, checkedAt: now, ...change }, now), false)
  }
  const reports = plan.targets.map(binding => ({ id: binding.id, attemptId: id, binding,
    status: 'success', startedAt: 11, observedAt: now }))
  const revoked = { ...live, checkedAt: now, session: { ...live.session, active: false } }
  assert.equal(campaign.cutoff(id, confirmation, revoked, reports, now,
    trustedUpdatePreflight(confirmation, now)).decision, 'stop')
  assert.throws(() => campaign.preview(2), /update-stage-locked/)
})

test('shorter live expiry cannot be lost, extended or renewed after reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-short-pin-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const mode of ['cutoff', 'renew', 'extend', 'ignored']) {
    const file = join(directory, mode + '.sqlite')
    let db = new DatabaseSync(file)
    let campaign = openSyntheticUpdateCampaign(db)
    const plan = campaign.preview(1)
    const confirmation = updateConfirmation(plan, 10)
    const targets = campaign.roster().filter(device => device.stage !== null).map(updateTarget)
    const live = checkedAt => ({ ...syntheticUpdateAuthority(), targets, checkedAt })
    const id = campaign.approve(1, null, confirmation, { ...live(10), expiresAt: 100 }, 10)
    const check = at => campaign.recheck(id, confirmation, { ...live(at), expiresAt: 20 }, at)
    if (mode === 'ignored') {
      assert.ok(campaign.recheck(id, confirmation, live(11), 11))
      db.exec('CREATE TRIGGER lost BEFORE UPDATE ON synthetic_update_expiry BEGIN SELECT RAISE(IGNORE); END')
      assert.throws(() => check(12), /update-recheck-unavailable/)
      db.exec('DROP TRIGGER lost')
    } else assert.ok(check(11))
    if (mode !== 'cutoff') {
      db.close()
      db = new DatabaseSync(file)
      campaign = openSyntheticUpdateCampaign(db)
      const at = mode === 'renew' ? 21 : 13
      assert.equal(campaign.recheck(id, confirmation, { ...live(at), expiresAt: 100 }, at), mode === 'extend')
    }
    const reports = plan.targets.map(binding => ({ id: binding.id, attemptId: id, binding,
      status: 'success', startedAt: 21, observedAt: 21 }))
    assert.equal(campaign.cutoff(id, confirmation, live(21), reports, 21,
      trustedUpdatePreflight(confirmation, 21)).decision, 'stop')
    db.close()
  }
})
