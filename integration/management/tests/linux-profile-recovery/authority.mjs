import assert from 'node:assert/strict'
import { createHash, generateKeyPairSync, randomUUID, sign, verify } from 'node:crypto'

const startingVersion = '0.5.7-local.2'
const versions = new Map([
  ['rollback', '0.5.7-local.1'],
  ['rollforward', '0.5.7'],
])
const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const digest = bytes => createHash('sha256').update(bytes).digest('hex')
const message = scope => Buffer.from(JSON.stringify(scope))
const unclaimed = new WeakMap()

export function initialInstallation(raw, baseline) {
  const root = Object.freeze({
    install(bytes) {
      assert.equal(arguments.length, 1, 'initial install accepts only archive bytes')
      assert.equal(raw.installCount(), 0, 'initial install already completed')
      assert.ok(Buffer.isBuffer(bytes), 'archive must be a Buffer')
      const snapshot = Buffer.from(bytes)
      assert.ok(baseline.equals(snapshot), 'expected initial version')
      // Copying caller-provided bytes can invoke user code.
      assert.equal(raw.installCount(), 0, 'initial install already completed')
      raw.install(snapshot, () => {})
    },
    inspect: () => raw.inspect(),
    desktopBuild: () => raw.desktopBuild(),
    damage: () => raw.damage(),
    installCount: () => raw.installCount(),
  })
  unclaimed.set(root, raw.install.bind(raw))
  return root
}

export function createRecoveryAuthority(profile, packages, nodes, clock = Date.now) {
  assert.ok(['agent', 'controller', 'full'].includes(profile), 'invalid profile')
  const targets = []
  const installers = new WeakMap()
  for (const { targetId, generation } of nodes) {
    assert.ok(typeof targetId === 'string' && /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(targetId),
      'invalid target ID')
    assert.ok(positiveInteger(generation), 'invalid target generation')
    assert.ok(!targets.some(target => target.targetId === targetId), 'duplicate target')
    const root = Object.freeze(packages.installation())
    assert.ok(!targets.some(target => target.root === root), 'duplicate installation')
    assert.equal(root.installCount(), 0, 'expected fresh installation')
    assert.ok(unclaimed.has(root), 'expected unclaimed installation')
    installers.set(root, unclaimed.get(root))
    unclaimed.delete(root)
    targets.push(Object.freeze({ targetId, generation, root }))
  }
  Object.freeze(targets)
  const { privateKey, publicKey } = generateKeyPairSync('ed25519')
  const pending = new WeakMap()

  function authorize({ targetId, generation, direction, allowDowngrade, expiresAt }) {
    const target = targets.find(candidate => candidate.targetId === targetId)
    assert.ok(target, 'unknown recovery target')
    assert.equal(generation, target.generation, 'recovery generation mismatch')
    assert.ok(positiveInteger(expiresAt), 'invalid approval bounds')
    const version = versions.get(direction)
    assert.ok(version, 'invalid recovery direction')
    assert.equal(allowDowngrade, direction === 'rollback', 'invalid downgrade approval')
    const archive = packages.archive(version)
    assert.ok(Buffer.isBuffer(archive) && archive.length > 0, 'invalid recovery archive')
    const bytes = Buffer.from(archive)
    const scope = Object.freeze({
      profile, platform: 'linux', architecture: 'arm64', startingVersion, version,
      dpkgVersion: version.replace('-', '~'),
      targetId, generation, direction, allowDowngrade, expiresAt,
      approvalId: randomUUID(), sha256: digest(bytes),
    })
    const proof = { scope, signature: sign(null, message(scope), privateKey), bytes }
    pending.set(proof, { scope, target })
    return proof
  }

  function apply(proof, context, installation) {
    const approval = pending.get(proof)
    assert.ok(approval, 'unknown or spent recovery proof')
    // An attempted application spends the approval, including on failure.
    pending.delete(proof)
    const { scope: expected, target } = approval
    const { scope, signature, bytes } = proof
    assert.deepStrictEqual(scope, expected, 'recovery scope mismatch')
    assert.ok(Buffer.isBuffer(signature) && Buffer.isBuffer(bytes), 'invalid recovery proof buffers')
    assert.ok(verify(null, message(expected), publicKey, signature), 'invalid recovery signature')
    const archive = Buffer.from(bytes)
    assert.equal(digest(archive), expected.sha256, 'recovery archive digest mismatch')

    function authorizeBeforeInstall() {
      assert.ok(installation === target.root, 'recovery installation mismatch')
      assert.equal(context.targetId, target.targetId, 'recovery target mismatch')
      assert.equal(context.generation, target.generation, 'recovery generation mismatch')
      assert.equal(context.allowDowngrade, expected.allowDowngrade, 'recovery downgrade approval mismatch')
      const now = clock()
      assert.ok(positiveInteger(now) && now < expected.expiresAt, 'invalid time or expired recovery proof')
    }

    authorizeBeforeInstall()
    const before = installation.inspect()
    assert.equal(before.healthy, false, 'recovery requires an unhealthy installation')
    assert.equal(before.profile, profile, 'installed profile mismatch')
    assert.equal(before.version, expected.startingVersion, 'installed version mismatch')
    const count = installation.installCount()
    installers.get(target.root)(archive, authorizeBeforeInstall)
    assert.equal(installation.installCount(), count + 1, 'unexpected recovery install count')
    const after = installation.inspect()
    assert.equal(after.profile, profile, 'recovery postcheck profile mismatch')
    assert.equal(after.version, expected.version, 'recovery postcheck version mismatch')
    assert.equal(after.healthy, true, 'recovery postcheck requires a healthy installation')
    return { profile, version: expected.version, healthy: true }
  }

  return Object.freeze({ authorize, apply, targets })
}
