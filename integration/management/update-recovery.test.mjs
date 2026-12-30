import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openSyntheticUpdateRecovery } from './registry/update-recovery.mjs'
import { failedUpdateFixture, recoveryPreflight, recoveryReport } from './tests/update-recovery-fixture.mjs'

test('only failed targets get scoped rollback or fixed-version rollforward', () => {
  using db = new DatabaseSync(':memory:')
  const { id, targets: [failed, otherFailed, healthy], live } = failedUpdateFixture(db)
  const recovery = openSyntheticUpdateRecovery(db)
  const begin = (target, direction, channel) => recovery.begin(id, target.id, live(14), 14,
    () => recoveryPreflight(id, target, direction, 14), channel)
  assert.equal(begin(healthy, 'rollback', true), null)
  assert.equal(recovery.read(id, healthy.id), undefined)
  for (const [target, direction, version] of [[failed, 'rollback', '1'], [otherFailed, 'rollforward', '3']]) {
    const handoff = begin(target, direction, true)
    assert.equal(handoff.direction, direction)
    assert.equal(handoff.version, version)
    assert.equal(recovery.read(id, target.id).report, null)
    assert.equal(recovery.report(id, target.id, recoveryReport(handoff, 15), 15), true)
    assert.equal(recovery.read(id, target.id).report.version, version)
    assert.equal(begin(target, direction, true), null)
  }
})

test('missing channel requires a new healthy report and current generation', () => {
  using db = new DatabaseSync(':memory:')
  const { id, targets: [target], live } = failedUpdateFixture(db)
  const recovery = openSyntheticUpdateRecovery(db)
  const evidence = recoveryPreflight(id, target, 'rollback', 14)
  evidence.targets[0].generation--
  assert.equal(recovery.begin(id, target.id, live(14), 14, () => evidence), null)
  evidence.targets[0].generation++
  const handoff = recovery.begin(id, target.id, live(14), 14, () => evidence)
  assert.equal(handoff.channel, 'manual')
  assert.equal(recovery.read(id, target.id).report, null)
  assert.equal(recovery.report(id, target.id, recoveryReport(handoff, 14), 15), false)
  const report = recoveryReport(handoff, 15)
  assert.equal(recovery.report(id, target.id, { ...report, generation: target.generation - 1 }, 15), false)
  assert.equal(recovery.report(id, target.id, report, 15), true)
  assert.equal(recovery.report(id, target.id, report, 15), false)
})

test('recovery requires both signed proofs and direction-specific approval', () => {
  using db = new DatabaseSync(':memory:')
  const { id, targets: [target], live } = failedUpdateFixture(db)
  const recovery = openSyntheticUpdateRecovery(db)
  for (const change of [
    row => { row.busy = true },
    row => { row.installedVersion = '1' },
    row => { row.artifact.signature.fill(0) },
    row => { row.recovery.signature.fill(0) },
    row => { row.recovery.bytes.fill(0) },
  ]) {
    const evidence = recoveryPreflight(id, target, 'rollback', 14)
    change(evidence.targets[0])
    assert.equal(recovery.begin(id, target.id, live(14), 14, () => evidence, true), null)
  }
  for (const overrides of [
    { allowDowngrade: false }, { expiresAt: 14 }, { version: '3' },
    { targetId: 'other' }, { generation: target.generation - 1 },
    { policy: { product: 'other' } },
  ]) {
    const evidence = recoveryPreflight(id, target, 'rollback', 14, overrides)
    assert.equal(recovery.begin(id, target.id, live(14), 14, () => evidence, true), null)
  }
  assert.equal(recovery.read(id, target.id), undefined)
})

test('fresh recovery proof cannot extend saved approval or a narrower recheck', () => {
  for (const [expiry, narrower] of [[13, undefined], [30, 13]]) {
    using db = new DatabaseSync(':memory:')
    const { id, targets: [target], live } = failedUpdateFixture(db, expiry, narrower)
    const recovery = openSyntheticUpdateRecovery(db)
    for (const now of [13, 14]) {
      const proof = recoveryPreflight(id, target, 'rollback', now, { approvedAt: now })
      for (const current of [live(now), { ...live(now), expiresAt: 99 }]) {
        assert.equal(recovery.begin(id, target.id, current, now, () => proof, true), null)
      }
    }
    assert.equal(recovery.read(id, target.id), undefined)
  }
})

test('deleted approval differs from unlimited approval even during preflight', () => {
  using db = new DatabaseSync(':memory:')
  const { id, targets: [target], live } = failedUpdateFixture(db)
  const recovery = openSyntheticUpdateRecovery(db)
  assert.equal(recovery.begin(id, target.id, live(14), 14, () => {
    db.prepare('DELETE FROM synthetic_update_expiry WHERE id = ?').run(id)
    return recoveryPreflight(id, target, 'rollback', 14)
  }), null)
  assert.equal(recovery.begin(id, target.id, live(14), 14, () => assert.fail('missing pin')), null)
  assert.equal(recovery.read(id, target.id), undefined)
})

test('report respects narrowed live and signed deadlines even on unlimited approval', () => {
  for (const signed of [true, false]) {
    using db = new DatabaseSync(':memory:')
    const { id, targets: [target], live } = failedUpdateFixture(db)
    const recovery = openSyntheticUpdateRecovery(db)
    const current = signed ? live(14) : { ...live(14), expiresAt: 16 }
    const handoff = recovery.begin(id, target.id, current, 14,
      () => recoveryPreflight(id, target, 'rollback', 14, { expiresAt: signed ? 16 : 30 }))
    assert.equal(recovery.report(id, target.id, recoveryReport(handoff, 15), 16), false)
    assert.equal(recovery.read(id, target.id).report, null)
  }
})
