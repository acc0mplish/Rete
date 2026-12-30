import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { decideUpdateStage, openSyntheticUpdateCampaign } from './registry/update-decision.mjs'
import { syntheticUpdateAuthority, updateConfirmation } from './registry/update-binding.mjs'
import { summarizeUpdate, syntheticUpdateRoster, updateTarget } from './registry/update-preview.mjs'
import { trustedUpdatePreflight } from './tests/update-execution-evidence.mjs'
function evidence(plan, now, failures = 0) {
  return plan.targets.map((binding, index) => ({
    id: binding.id, attemptId: plan.id, binding: { ...binding }, startedAt: now, observedAt: now,
    status: index < failures ? 'failure' : 'success',
  }))
}

function liveAt(campaign, now) {
  return { ...syntheticUpdateAuthority(), checkedAt: now,
    targets: campaign.roster().filter(device => device.stage !== null).map(updateTarget) }
}

function approve(campaign, stage, now, parentId = null) {
  const plan = campaign.preview(stage, parentId)
  const confirmation = updateConfirmation(plan, now)
  assert.equal(campaign.approve(stage, parentId, confirmation, liveAt(campaign, now), now), plan.id)
  return { plan, confirmation }
}

test('strict thresholds and the inclusive canary deadline use exact integers', () => {
  for (const [stage, failures, expected] of [
    [1, 0, 'expand'], [2, 0, 'expand'], [2, 1, 'stop'], [3, 1, 'expand'],
    [3, 2, 'stop'], [4, 2, 'complete'], [4, 3, 'stop'],
  ]) {
    const devices = syntheticUpdateRoster().filter(row => row.stage === stage)
    const reports = evidence({ id: 'fixture', targets: devices.map(updateTarget) }, 1, failures)
    const cutoffAt = 900_001
    reports.at(-1).observedAt = cutoffAt
    const score = () => summarizeUpdate(devices, reports, { from: 1, cutoffAt: cutoffAt + 1 })
    assert.equal(decideUpdateStage(stage, score()), expected)
    if (stage === 1) {
      reports.at(-1).observedAt++
      reports.at(-1).startedAt++
      assert.equal(decideUpdateStage(stage, score()), 'stop')
    }
  }
})

test('all original stages can reach a final review in order', () => {
  using db = new DatabaseSync(':memory:')
  const campaign = openSyntheticUpdateCampaign(db)
  for (const [stage, failures, expected] of [
    [1, 0, 'expand'], [2, 0, 'expand'], [3, 1, 'expand'], [4, 2, 'complete'],
  ]) {
    const now = stage * 10
    const { plan, confirmation } = approve(campaign, stage, now)
    assert.equal(campaign.recheck(plan.id, confirmation, liveAt(campaign, now + 1), now + 1), true)
    const result = campaign.cutoff(plan.id, confirmation, liveAt(campaign, now + 2),
      evidence(plan, now + 1, failures), now + 2, trustedUpdatePreflight(confirmation, now + 2))
    assert.equal(result.decision, expected)
    assert.equal(result.outcomes.length, plan.targets.length)
  }
})

test('latest recheck survives reopen and bounds cutoff and execution', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-update-clock-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'campaign.sqlite')
  let accepted
  {
    using db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    accepted = approve(campaign, 1, 10)
    for (const now of [11, 20]) {
      assert.equal(campaign.recheck(accepted.plan.id, accepted.confirmation, liveAt(campaign, now), now), true)
    }
  }
  using db = new DatabaseSync(file)
  const campaign = openSyntheticUpdateCampaign(db)
  const { plan, confirmation } = accepted
  assert.throws(() => campaign.cutoff(plan.id, confirmation, liveAt(campaign, 12), evidence(plan, 11), 12),
    /update-cutoff-unavailable/)
  const reports = evidence(plan, 21, 1)
  reports[0].startedAt = 11
  const result = campaign.cutoff(plan.id, confirmation, liveAt(campaign, 21), reports, 21, trustedUpdatePreflight(confirmation, 21))
  assert.deepEqual([result.evidenceValid, result.retryable, result.decision], [false, false, 'stop'])
})

test('recheck rejects rollback and expiry without revival', () => {
  for (const invalid of [{ checkedAt: 19 }, { checkedAt: 20 }, { checkedAt: 21, expiresAt: 21 }]) {
    using db = new DatabaseSync(':memory:')
    const campaign = openSyntheticUpdateCampaign(db)
    const { plan, confirmation } = approve(campaign, 1, 10)
    const check = now => campaign.recheck(plan.id, confirmation, liveAt(campaign, now), now)
    assert.equal(check(20), true)
    const live = { ...liveAt(campaign, invalid.checkedAt), ...invalid }
    assert.equal(campaign.recheck(plan.id, confirmation, live, invalid.checkedAt), false)
    assert.equal(check(21), false)
    assert.equal(campaign.cutoff(plan.id, confirmation, liveAt(campaign, 21), evidence(plan, 20), 21, trustedUpdatePreflight(confirmation, 21)).decision, 'stop')
  }
})

test('restoring live authority cannot revive a rejected attempt after reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-update-recheck-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'campaign.sqlite')
  let accepted
  {
    using db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    accepted = approve(campaign, 1, 10)
    const live = liveAt(campaign, 11)
    live.approval.active = false
    assert.equal(campaign.recheck(accepted.plan.id, accepted.confirmation, live, 11), false)
  }
  using db = new DatabaseSync(file)
  const campaign = openSyntheticUpdateCampaign(db)
  const { plan, confirmation } = accepted
  assert.equal(campaign.recheck(plan.id, confirmation, liveAt(campaign, 12), 12), false)
  const result = campaign.cutoff(plan.id, confirmation, liveAt(campaign, 13), evidence(plan, 12), 13, trustedUpdatePreflight(confirmation, 13))
  assert.equal(result.decision, 'stop')
  assert.equal(result.retryable, false)
  assert.throws(() => campaign.preview(2), /update-stage-locked/)
  assert.throws(() => campaign.preview(1, plan.id), /update-parent-unavailable/)
})

test('rejection is scoped to its attempt and cannot authorize a retry', () => {
  using db = new DatabaseSync(':memory:')
  const campaign = openSyntheticUpdateCampaign(db)
  const { plan, confirmation } = approve(campaign, 1, 10)
  const live = liveAt(campaign, 11)
  live.targets.pop()
  assert.equal(campaign.recheck(plan.id, confirmation, live, 11), false)
  const stopped = campaign.cutoff(plan.id, confirmation, liveAt(campaign, 12), evidence(plan, 11, 1), 12, trustedUpdatePreflight(confirmation, 12))
  assert.equal(stopped.retryable, false)
  assert.throws(() => campaign.preview(1, plan.id), /update-parent-unavailable/)

  using other = new DatabaseSync(':memory:')
  const fresh = openSyntheticUpdateCampaign(other)
  const next = approve(fresh, 1, 13)
  assert.equal(fresh.recheck(next.plan.id, next.confirmation, liveAt(fresh, 14), 14), true)
  assert.equal(fresh.cutoff(next.plan.id, next.confirmation, liveAt(fresh, 15),
    evidence(next.plan, 14), 15, trustedUpdatePreflight(next.confirmation, 15)).decision, 'expand')
})

test('unknown, held, canceled and mismatched evidence stop expansion', () => {
  for (const status of ['unknown', 'held', 'canceled', 'mismatch', 'missing']) {
    using db = new DatabaseSync(':memory:')
    const campaign = openSyntheticUpdateCampaign(db)
    const { plan, confirmation } = approve(campaign, 1, 10)
    const reports = evidence(plan, 11)
    assert.equal(campaign.recheck(plan.id, confirmation, liveAt(campaign, 11), 11), true)
    if (status === 'missing') reports.pop()
    else if (status === 'mismatch') reports[0].binding.version = 'wrong'
    else reports[0].status = status
    const result = campaign.cutoff(plan.id, confirmation, liveAt(campaign, 12), reports, 12, trustedUpdatePreflight(confirmation, 12))
    assert.equal(result.decision, 'stop')
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
  }
})

test('approval and cutoff survive reopening and retries preserve exact failed lineage', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-update-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'campaign.sqlite')
  let accepted
  {
    using db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
    accepted = approve(campaign, 1, 10)
  }
  const { plan, confirmation } = accepted
  const reports = evidence(plan, 11, 2)
  {
    using db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    assert.deepEqual(campaign.readAttempt(plan.id), { confirmation, cutoff: null })
    assert.equal(campaign.recheck(plan.id, confirmation, liveAt(campaign, 11), 11), true)
    const result = campaign.cutoff(plan.id, confirmation, liveAt(campaign, 12), reports, 12, trustedUpdatePreflight(confirmation, 12))
    assert.equal(result.decision, 'stop')
    assert.equal(result.retryable, true)
  }
  {
    using db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    assert.throws(() => campaign.cutoff(plan.id, confirmation, liveAt(campaign, 13), reports, 13),
      /update-cutoff-unavailable/)
    const retry = approve(campaign, 1, 13, plan.id)
    assert.deepEqual(retry.plan.targets, plan.targets.slice(0, 2))
    assert.equal(retry.plan.parentId, plan.id)
    assert.throws(() => campaign.preview(1, plan.id), /update-attempt-exists/)
    assert.equal(campaign.recheck(retry.plan.id, retry.confirmation, liveAt(campaign, 14), 14), true)
    const result = campaign.cutoff(retry.plan.id, retry.confirmation, liveAt(campaign, 15),
      evidence(retry.plan, 14, 1), 15, trustedUpdatePreflight(retry.confirmation, 15))
    assert.equal(result.decision, 'retry-reviewed')
    assert.deepEqual(campaign.preview(1, retry.plan.id).targets, plan.targets.slice(0, 1))
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
  }
})

test('ignored or replaced cutoff consumes the grant and blocks stage two', () => {
  for (const trigger of [
    'BEFORE UPDATE OF cutoff ON synthetic_update_attempt BEGIN SELECT RAISE(IGNORE); END',
    'AFTER UPDATE OF cutoff ON synthetic_update_attempt WHEN NEW.cutoff IS NOT NULL BEGIN UPDATE synthetic_update_attempt SET cutoff = NULL WHERE id = NEW.id; END',
  ]) {
    using db = new DatabaseSync(':memory:')
    const campaign = openSyntheticUpdateCampaign(db)
    const { plan, confirmation } = approve(campaign, 1, 10)
    assert.ok(campaign.recheck(plan.id, confirmation, liveAt(campaign, 11), 11))
    db.exec('CREATE TRIGGER lost_cutoff ' + trigger)
    const finish = () => campaign.cutoff(plan.id, confirmation, liveAt(campaign, 12), evidence(plan, 11), 12, trustedUpdatePreflight(confirmation, 12))
    assert.throws(finish, /update-cutoff-unavailable/)
    assert.equal(campaign.readAttempt(plan.id).cutoff, null)
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
    db.exec('DROP TRIGGER lost_cutoff')
    assert.equal(campaign.recheck(plan.id, confirmation, liveAt(campaign, 13), 13), false)
    assert.partialDeepStrictEqual(finish(), { decision: 'stop', retryable: false })
    assert.throws(() => campaign.preview(2), /update-stage-locked/)
  }
})
test('ignored approval cannot return an attempt ID', () => {
  using db = new DatabaseSync(':memory:')
  const campaign = openSyntheticUpdateCampaign(db)
  const plan = campaign.preview(1)
  db.exec('CREATE TRIGGER lost BEFORE INSERT ON synthetic_update_attempt BEGIN SELECT RAISE(IGNORE); END')
  assert.throws(() => campaign.approve(1, null, updateConfirmation(plan, 10), liveAt(campaign, 10), 10),
    /update-approval-unavailable/)
  assert.equal(campaign.readAttempt(plan.id), undefined)
})

test('ignored recheck marker cannot revive an earlier grant across reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-lost-marker-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const file = join(directory, 'update.sqlite')
  const db = new DatabaseSync(file)
  const campaign = openSyntheticUpdateCampaign(db)
  const { plan, confirmation } = approve(campaign, 1, 10)
  assert.ok(campaign.recheck(plan.id, confirmation, liveAt(campaign, 11), 11))
  db.exec('CREATE TRIGGER lost BEFORE UPDATE ON synthetic_update_recheck BEGIN SELECT RAISE(IGNORE); END')
  const revoked = liveAt(campaign, 12)
  revoked.approval.active = false
  assert.throws(() => campaign.recheck(plan.id, confirmation, revoked, 12), /update-rejection-unavailable/)
  db.exec('DROP TRIGGER lost')
  db.close()
  using restored = new DatabaseSync(file)
  const fresh = openSyntheticUpdateCampaign(restored)
  assert.equal(fresh.recheck(plan.id, confirmation, liveAt(fresh, 13), 13), false)
  const result = fresh.cutoff(plan.id, confirmation, liveAt(fresh, 14), evidence(plan, 13), 14, trustedUpdatePreflight(confirmation, 14))
  assert.equal(result.decision, 'stop')
  assert.equal(result.retryable, false)
  assert.throws(() => fresh.preview(2), /update-stage-locked/)
})

test('lost start cannot reuse a successful check locally or after reopen', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-start-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const reopen of [false, true]) {
    const file = join(directory, String(reopen) + '.sqlite')
    let db = new DatabaseSync(file)
    let campaign = openSyntheticUpdateCampaign(db)
    const { plan, confirmation } = approve(campaign, 1, 10)
    assert.ok(campaign.recheck(plan.id, confirmation, liveAt(campaign, 11), 11))
    db.exec('CREATE TRIGGER lost BEFORE INSERT ON synthetic_update_check_started BEGIN SELECT RAISE(IGNORE); END')
    const revoked = liveAt(campaign, 12)
    revoked.approval.active = false
    assert.throws(() => campaign.recheck(plan.id, confirmation, revoked, 12), /update-recheck-unavailable/)
    db.exec('DROP TRIGGER lost')
    if (reopen) {
      db.close()
      db = new DatabaseSync(file)
      campaign = openSyntheticUpdateCampaign(db)
    }
    const result = campaign.cutoff(plan.id, confirmation, liveAt(campaign, 13), evidence(plan, 11), 13, trustedUpdatePreflight(confirmation, 13))
    assert.equal(result.decision, 'stop')
    assert.equal(result.retryable, false)
    db.close()
  }
})

test('approval expiry survives reopen, extension and missing legacy pins', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-expiry-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  for (const mode of ['omitted', 'extended', 'legacy', 'cutoff']) {
    const file = join(directory, mode + '.sqlite')
    const db = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(db)
    const plan = campaign.preview(1)
    const confirmation = updateConfirmation(plan, 10)
    campaign.approve(1, null, confirmation, { ...liveAt(campaign, 10), expiresAt: 20 }, 10)
    if (mode === 'legacy') db.exec('DROP TABLE synthetic_update_expiry')
    db.close()
    using restored = new DatabaseSync(file)
    const fresh = openSyntheticUpdateCampaign(restored)
    const now = mode === 'cutoff' || mode === 'legacy' ? 19 : 21
    const live = liveAt(fresh, now)
    if (mode === 'extended') live.expiresAt = 30
    assert.equal(fresh.recheck(plan.id, confirmation, live, now), mode === 'cutoff')
    assert.equal(fresh.cutoff(plan.id, confirmation, liveAt(fresh, 21), evidence(plan, now), 21, trustedUpdatePreflight(confirmation, 21)).decision, 'stop')
  }
})
