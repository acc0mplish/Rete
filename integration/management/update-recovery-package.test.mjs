import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { openSyntheticUpdateRecovery } from './registry/update-recovery.mjs'
import { failedUpdateFixture, recoveryPreflight, recoveryReport } from './tests/update-recovery-fixture.mjs'
import { createRecoveryPackageFixture } from './tests/update-recovery-package.mjs'

test('signed recovery reads back fixed marker packages from private dpkg roots', {
  skip: process.env.RETE_RUN_LOCAL_PACKAGE_FIXTURE !== '1',
}, t => {
  const packages = createRecoveryPackageFixture(t)
  using db = new DatabaseSync(':memory:')
  const { id, targets: [first, second, healthy], live } = failedUpdateFixture(db)
  const recovery = openSyntheticUpdateRecovery(db)
  const healthyRoot = packages.installation()
  assert.equal(recovery.begin(id, healthy.id, live(14), 14, () => assert.fail('healthy preflight'), true), null)

  for (const [target, direction, version] of [[first, 'rollback', '1'], [second, 'rollforward', '3']]) {
    const root = packages.installation()
    const evidence = recoveryPreflight(id, target, direction, 14)
    evidence.targets[0].installedVersion = root.read().version
    const handoff = recovery.begin(id, target.id, live(14), 14, () => evidence, true)
    assert.equal(recovery.read(id, target.id).report, null)
    const installed = root.recover(handoff)
    assert.equal(installed.version, version)
    assert.equal(recovery.report(id, target.id, { ...recoveryReport(handoff, 15), ...installed }, 15), true)
    assert.equal(recovery.read(id, target.id).report.marker, installed.marker)
  }
  assert.equal(healthyRoot.read().version, '2')
  assert.equal(recovery.read(id, healthy.id), undefined)
})
