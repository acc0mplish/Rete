import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openSyntheticUpdateRecovery } from './registry/update-recovery.mjs'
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
