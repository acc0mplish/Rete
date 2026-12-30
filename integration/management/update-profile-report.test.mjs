import assert from 'node:assert/strict'
import test from 'node:test'
import { installationIngress } from './tests/installation-ingress-fixture.mjs'
import { createRecoveryAuthority } from './tests/linux-profile-recovery/authority.mjs'
import { createProfilePackages } from './tests/linux-profile-recovery/packages.mjs'
import { currentBuild, submitBuild } from './tests/linux-profile-recovery/report.mjs'
import './tests/linux-profile-recovery/report-negative.mjs'

const initialVersion = '0.5.7-local.2'
const enabled = process.env.RETE_RUN_LOCAL_PACKAGE_FIXTURE === '1'
  && process.env.RETE_RUN_PROFILE_RECOVERY === '1'
const recoveries = [
  { certificate: 'original', wrongCertificate: 'unrelated', targetId: 'pc-1',
    direction: 'rollback', allowDowngrade: true, version: '0.5.7-local.1' },
  { certificate: 'unrelated', wrongCertificate: 'original', targetId: 'pc-2',
    direction: 'rollforward', allowDowngrade: false, version: '0.5.7' },
]

function reportRows(f, { targetId, generation }) {
  return f.inspect(db => {
    const installation = db.prepare(`
      SELECT i.sequence, i.received_at, i.os, i.version
      FROM assignment AS a JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
      WHERE a.id = ? AND a.generation = ? AND i.active = 1
    `).get(targetId, generation)
    const history = db.prepare(`
      SELECT h.sequence, h.received_at, h.os, h.version, h.desktop_build
      FROM assignment AS a JOIN report_history AS h ON h.binding = a.binding
      WHERE a.id = ? AND a.generation = ?
      ORDER BY h.sequence
    `).all(targetId, generation)
    const current = db.prepare(`
      SELECT b.sequence, b.desktop_build
      FROM assignment AS a JOIN report_desktop_build AS b ON b.binding = a.binding
      WHERE a.id = ? AND a.generation = ?
    `).get(targetId, generation)
    return { installation, history, current }
  })
}

test('signed Linux profile recovery reports actual desktop builds over mTLS', {
  skip: enabled ? false : 'Both local package fixture and profile recovery must be enabled',
}, async t => {
  for (const profile of ['agent', 'controller', 'full']) {
    await t.test(profile, async t => {
      // Package creation checks the isolated container, loopback-only network and pinned inputs.
      const packages = createProfilePackages(t, profile)
      const f = await installationIngress(t)
      const devices = recoveries.map(({ certificate, targetId }) => {
        const { id, generation } = f[certificate]
        assert.equal(id, targetId)
        return { targetId, generation }
      })
      const authority = createRecoveryAuthority(profile, packages, devices)
      const { targets } = authority
      const expected = version => ({
        schemaVersion: 1, os: 'linux', profile, version,
        microphoneExcluded: false, terminalExcluded: false,
      })
      const baseline = expected(initialVersion)
      const snapshot = () => targets.map(target => reportRows(f, target))

      for (const { root } of targets) {
        root.install(packages.archive(initialVersion))
        assert.deepEqual(root.desktopBuild(), baseline)
      }
      await f.start()
      for (const [index, target] of targets.entries()) {
        assert.equal(currentBuild(f, target), null)
        assert.equal(await submitBuild(f, recoveries[index].certificate, target, 1), true)
        assert.deepEqual(currentBuild(f, target), { sequence: 1, desktopBuild: baseline })
      }
      const savedBaseline = snapshot()
      for (const [index, target] of targets.entries()) {
        target.root.damage()
        assert.equal(target.root.desktopBuild(), null)
        assert.equal(await submitBuild(f, recoveries[index].certificate, target, 2), false)
        assert.deepEqual(snapshot(), savedBaseline)
      }

      const recovered = []
      for (const [index, target] of targets.entries()) {
        const { targetId, generation, root } = target
        const { certificate, wrongCertificate, direction, allowDowngrade, version } = recoveries[index]
        const context = { targetId, generation, allowDowngrade }
        const proof = authority.authorize({ ...context, direction, expiresAt: Date.now() + 60_000 })
        assert.deepEqual(authority.apply(proof, context, root), { profile, version, healthy: true })
        assert.equal(root.installCount(), 2)
        const desktopBuild = expected(version)
        assert.deepEqual(root.desktopBuild(), desktopBuild)

        const before = snapshot()
        assert.equal(await submitBuild(f, wrongCertificate, target, 2), false)
        assert.deepEqual(snapshot(), before)
        assert.equal(await submitBuild(f, certificate, target, 2), true)
        const after = snapshot()
        assert.deepEqual(after[1 - index], before[1 - index])
        assert.deepEqual(after[index].history.map(row => ({
          sequence: row.sequence, desktopBuild: JSON.parse(row.desktop_build),
        })), [
          { sequence: 1, desktopBuild: baseline },
          { sequence: 2, desktopBuild },
        ])
        recovered.push({ sequence: 2, desktopBuild })
        assert.deepEqual(currentBuild(f, target), recovered[index])
      }

      const savedRecovery = snapshot()
      await f.start()
      assert.deepEqual(snapshot(), savedRecovery)
      assert.deepEqual(targets.map(target => currentBuild(f, target)), recovered)
    })
  }
})
