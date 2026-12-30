import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { syntheticUpdateAuthority, updateConfirmation } from './registry/update-binding.mjs'
import { openSyntheticUpdateCampaign } from './registry/update-decision.mjs'
import { updateTarget } from './registry/update-preview.mjs'
import { trustedUpdatePreflight } from './tests/update-execution-evidence.mjs'

for (const mode of ['busy', 'lost-rejection', 'lost-cutoff', 'lost-policy', 'stale-grant', 'fresh-grant']) {
  test(`cutoff after reopening with ${mode}`, t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-update-execution-'))
    t.after(() => rmSync(directory, { recursive: true, force: true }))
    const file = join(directory, 'campaign.sqlite')
    let confirmation, targets, id
    const live = checkedAt => ({ ...syntheticUpdateAuthority(), checkedAt, targets })
    const preflight = (checkedAt, busy) => trustedUpdatePreflight(confirmation, checkedAt, busy)
    const reports = now => confirmation.targets.map(binding => ({
      id: binding.id, attemptId: id, binding, status: 'success', startedAt: now, observedAt: now,
    }))

    {
      using db = new DatabaseSync(file)
      const campaign = openSyntheticUpdateCampaign(db)
      targets = campaign.roster().filter(row => row.stage !== null).map(updateTarget)
      confirmation = updateConfirmation(campaign.preview(1), 10)
      id = campaign.approve(1, null, confirmation, live(10), 10)
      assert.equal(campaign.recheck(id, confirmation, live(11), 11), true)
      const cut = busy => campaign.cutoff(id, confirmation, live(12), reports(12), 12, preflight(12, busy))
      if (mode === 'busy') assert.equal(cut(true).decision, 'stop')
      if (mode === 'lost-rejection') {
        db.exec(`CREATE TRIGGER lose_rejection BEFORE INSERT ON synthetic_update_rejection
          BEGIN SELECT RAISE(IGNORE); END`)
        assert.throws(() => cut(true), /update-rejection-unavailable/)
        db.exec('DROP TRIGGER lose_rejection')
      }
      if (mode === 'lost-cutoff') {
        db.exec(`CREATE TRIGGER lose_cutoff BEFORE UPDATE OF cutoff ON synthetic_update_attempt
          BEGIN SELECT RAISE(IGNORE); END`)
        assert.throws(() => cut(false), /update-cutoff-unavailable/)
        db.exec('DROP TRIGGER lose_cutoff')
      }
      if (mode === 'lost-policy') db.exec('DELETE FROM synthetic_update_artifact_pin')
    }

    using reopened = new DatabaseSync(file)
    const campaign = openSyntheticUpdateCampaign(reopened)
    if (['busy', 'lost-rejection', 'lost-cutoff'].includes(mode)) {
      assert.equal(campaign.recheck(id, confirmation, live(13), 13), false)
    } else if (['fresh-grant', 'lost-policy'].includes(mode)) {
      assert.equal(campaign.recheck(id, confirmation, live(13), 13), true)
    }
    const recoveredReports = reports(14)
    if (mode === 'lost-cutoff') recoveredReports[0].status = 'failure'
    const cut = () => campaign.cutoff(id, confirmation, live(14), recoveredReports, 14, preflight(14))
    if (mode === 'busy') assert.throws(cut, /update-cutoff-unavailable/)
    else assert.equal(cut().decision, mode === 'fresh-grant' ? 'expand' : 'stop')
    assert.equal(campaign.readAttempt(id).cutoff.retryable, false)
    if (mode === 'lost-cutoff') assert.throws(() => campaign.preview(1, id), /update-parent-unavailable/)
    if (mode !== 'fresh-grant') assert.throws(() => campaign.preview(2), /update-stage-locked/)
  })
}
