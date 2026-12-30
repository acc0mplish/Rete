import assert from 'node:assert/strict'
import test from 'node:test'
import './tests/linux-profile-recovery/authority.test.mjs'
import { createRecoveryAuthority } from './tests/linux-profile-recovery/authority.mjs'
import { createProfilePackages } from './tests/linux-profile-recovery/packages.mjs'

const initialVersion = '0.5.7-local.2'
const enabled = process.env.RETE_RUN_LOCAL_PACKAGE_FIXTURE === '1'
  && process.env.RETE_RUN_PROFILE_RECOVERY === '1'

test('signed Linux profile recovery from damaged installations', {
  skip: enabled ? false : 'Both local package fixture and profile recovery must be enabled',
}, async t => {
  for (const profile of ['agent', 'controller', 'full']) {
    await t.test(profile, t => {
      const packages = createProfilePackages(t, profile)
      const authority = createRecoveryAuthority(profile, packages, [
        { targetId: 'node-a', generation: 1 },
        { targetId: 'node-b', generation: 1 },
        { targetId: 'node-c', generation: 1 },
      ])
      const { targets } = authority
      const [rollback, rollforward, healthy] = targets
      const installed = (version, healthy) => ({ profile, version, healthy })

      const standalone = packages.installation()
      assert.throws(() => standalone.install(packages.archive('0.5.7')), /initial version/)
      assert.equal(standalone.installCount(), 0)
      for (const { root } of targets) {
        assert.throws(() => root.install(packages.archive('0.5.7-local.1')), /initial version/)
        assert.equal(root.installCount(), 0)
        root.install(packages.archive(initialVersion))
        assert.throws(() => root.install(packages.archive(initialVersion)), /already completed/)
      }
      for (const { root } of targets) {
        assert.deepEqual(root.inspect(), installed(initialVersion, true))
        assert.equal(root.installCount(), 1)
      }

      rollback.root.damage()
      assert.deepEqual(rollback.root.inspect(), installed(initialVersion, false))
      assert.deepEqual(rollforward.root.inspect(), installed(initialVersion, true))
      rollforward.root.damage()
      assert.deepEqual(rollforward.root.inspect(), installed(initialVersion, false))
      assert.deepEqual(healthy.root.inspect(), installed(initialVersion, true))

      const recoveries = [
        { target: rollback, direction: 'rollback', allowDowngrade: true, version: '0.5.7-local.1' },
        { target: rollforward, direction: 'rollforward', allowDowngrade: false, version: '0.5.7' },
      ]

      for (const { target, direction, allowDowngrade, version } of recoveries) {
        const { targetId, generation, root } = target
        const expiresAt = Date.now() + 60_000
        const request = { targetId, generation, direction, allowDowngrade, expiresAt }
        const context = { targetId, generation, allowDowngrade }
        const bytes = packages.archive(version)
        assert.throws(() => root.install(bytes), /already completed/)
        assert.throws(() => root.install(bytes, () => {}), /only archive/)
        assert.throws(() => standalone.install.call(root, bytes), /initial version/)
        assert.equal(root.installCount(), 1)
        assert.deepEqual(root.inspect(), installed(initialVersion, false))

        if (direction === 'rollback') {
          const swapped = authority.authorize(request)
          assert.throws(() => authority.apply(swapped, context, rollforward.root), /installation mismatch/)
          assert.throws(() => authority.apply(swapped, context, root), /spent/)
          const proof = authority.authorize(request)
          proof.bytes[0] ^= 1
          assert.throws(() => authority.apply(proof, context, root), /recovery archive digest mismatch/)
          assert.deepEqual(rollback.root.inspect(), installed(initialVersion, false))
          assert.deepEqual(rollforward.root.inspect(), installed(initialVersion, false))
          assert.deepEqual(healthy.root.inspect(), installed(initialVersion, true))
          assert.deepEqual(targets.map(({ root }) => root.installCount()), [1, 1, 1])
        }

        const proof = authority.authorize(request)
        assert.deepEqual(authority.apply(proof, context, root), installed(version, true))
      }

      const readbacks = targets.map(({ targetId, root }) => ({
        targetId,
        ...root.inspect(),
        installCount: root.installCount(),
      }))
      assert.deepEqual(readbacks, [
        { targetId: 'node-a', ...installed('0.5.7-local.1', true), installCount: 2 },
        { targetId: 'node-b', ...installed('0.5.7', true), installCount: 2 },
        { targetId: 'node-c', ...installed(initialVersion, true), installCount: 1 },
      ])
      t.diagnostic(JSON.stringify({ event: 'linux-profile-recovery', profile, targets: readbacks }))
    })
  }
})
