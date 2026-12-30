import assert from 'node:assert/strict'
import test from 'node:test'
import { createRecoveryAuthority, initialInstallation } from './authority.mjs'

const startingVersion = '0.5.7-local.2'
const rollbackVersion = '0.5.7-local.1'
const rollforwardVersion = '0.5.7'

function fixture({ profile = 'full', direction = 'rollback', healthy = false, failPostcheck = false } = {}) {
  const archive = version => Buffer.from(`${profile}:${version}`)
  const time = { now: 19 }
  const hooks = {}
  const allowDowngrade = direction === 'rollback'
  const context = { targetId: 'node-a', generation: 3, allowDowngrade }
  const approval = { targetId: 'node-a', generation: 3, direction, allowDowngrade, expiresAt: 20 }
  function createInstallation() {
    let state
    let count = 0
    return initialInstallation({
      inspect() {
        hooks.inspect?.()
        return { ...state }
      },
      install(bytes, authorizeBeforeInstall) {
        const version = [startingVersion, rollbackVersion, rollforwardVersion]
          .find(value => bytes.equals(archive(value)))
        assert.ok(version, 'mock expected exact archive bytes')
        authorizeBeforeInstall()
        count++
        state = { profile, version, healthy: version === startingVersion || !failPostcheck }
      },
      damage() { state.healthy = false },
      installCount: () => count,
    }, archive(startingVersion))
  }
  const authority = createRecoveryAuthority(profile, { archive, installation: createInstallation }, [
    { targetId: 'node-a', generation: 3 },
    { targetId: 'node-b', generation: 3 },
  ], () => time.now)
  for (const { root } of authority.targets) {
    assert.equal(root.installCount(), 0)
    assert.throws(() => root.install(archive(rollbackVersion)), /initial version/)
    assert.throws(() => root.install(archive(startingVersion), () => {}), /only archive/)
    assert.equal(root.installCount(), 0)
    root.install(archive(startingVersion))
    assert.throws(() => root.install(archive(startingVersion)), /already completed/)
    assert.equal(root.installCount(), 1)
    if (!healthy) root.damage()
  }
  return { authority, approval, context, installation: authority.targets[0].root, time, hooks }
}

export function registerRecoveryAuthorityTests(register = test) {
  register('damaged roots reject direct installs with or without callbacks', () => {
    const { installation } = fixture()
    const before = installation.inspect()
    for (const version of [startingVersion, rollbackVersion, rollforwardVersion]) {
      const bytes = Buffer.from(`full:${version}`)
      assert.throws(() => installation.install(bytes), /already completed/)
      assert.throws(() => installation.install(bytes, () => {}), /only archive/)
      assert.equal(installation.installCount(), 1)
      assert.deepEqual(installation.inspect(), before)
    }
  })
  for (const [profile, direction, version, dpkgVersion] of [
    ['agent', 'rollback', rollbackVersion, '0.5.7~local.1'],
    ['controller', 'rollforward', rollforwardVersion, '0.5.7'],
    ['full', 'rollback', rollbackVersion, '0.5.7~local.1'],
  ]) {
    register(`authority recovers ${profile} via ${direction} once`, () => {
      const { authority, approval, context, installation } = fixture({ profile, direction })
      const proof = authority.authorize(approval)
      const second = authority.authorize(approval)
      assert.notEqual(proof.scope.approvalId, second.scope.approvalId)
      assert.notEqual(proof.bytes, second.bytes)
      assert.ok(Object.isFrozen(proof.scope))
      assert.equal(proof.scope.platform, 'linux')
      assert.equal(proof.scope.architecture, 'arm64')
      assert.equal(proof.scope.dpkgVersion, dpkgVersion)
      assert.deepEqual(authority.apply(proof, context, installation), { profile, version, healthy: true })
      assert.throws(() => authority.apply(proof, context, installation), /spent/)
      assert.equal(installation.installCount(), 2)
    })
  }

  const rejected = [
    ['rejects mutated bytes', proof => { proof.bytes[0] ^= 1 }, /digest/],
    ['rejects mutated signature', proof => { proof.signature[0] ^= 1 }, /signature/],
    ['rejects changed scope', proof => {
      proof.scope = { ...proof.scope, architecture: 'other' }
    }, /scope/],
    ['rejects a substituted target', (_, context) => { context.targetId = 'node-b' }, /target/],
    ['rejects a substituted generation', (_, context) => { context.generation++ }, /generation/],
    ['rejects rollback without downgrade approval', (_, context) => {
      context.allowDowngrade = false
    }, /downgrade/],
  ]
  for (const [name, mutate, error] of rejected) {
    register(`authority ${name} and spends the proof`, () => {
      const { authority, approval, context, installation } = fixture()
      const proof = authority.authorize(approval)
      const before = installation.inspect()
      const changedContext = { ...context }
      mutate(proof, changedContext)
      assert.throws(() => authority.apply(proof, changedContext, installation), error)
      assert.throws(() => authority.apply(proof, context, installation), /spent/)
      assert.equal(installation.installCount(), 1)
      assert.deepEqual(installation.inspect(), before)
    })
  }

  register('authority rejects another damaged installation with the approved context', () => {
    const { authority, approval, context, installation } = fixture()
    const other = authority.targets[1].root
    assert.deepEqual(other.inspect(), installation.inspect())
    const proof = authority.authorize(approval)
    assert.throws(() => authority.apply(proof, context, other), /installation mismatch/)
    assert.throws(() => authority.apply(proof, context, installation), /spent/)
    assert.equal(other.installCount(), 1)
    assert.equal(installation.installCount(), 1)
  })

  register('authority fixes target identity and generation at setup', () => {
    const { authority, approval } = fixture()
    const [first, second] = authority.targets
    assert.throws(() => { first.root = second.root }, TypeError)
    assert.throws(() => { first.root.install = second.root.install }, TypeError)
    assert.throws(() => { first.generation++ }, TypeError)
    assert.throws(() => { authority.targets[0] = second }, TypeError)
    assert.throws(() => authority.authorize({ ...approval, generation: 4 }), /generation/)
    assert.throws(() => authority.authorize({ ...approval, targetId: 'unknown' }), /target/)
  })

  for (const [name, change, error, inspections] of [
    ['expiry at apply', ({ time }) => { time.now = 20 }, /expired/, 0],
    ['expiry during inspection', ({ time, hooks }) => {
      hooks.change = () => { time.now = 20 }
    }, /expired/, 1],
    ['generation change during inspection', ({ context, hooks }) => {
      hooks.change = () => { context.generation++ }
    }, /generation/, 1],
  ]) {
    register(`authority rejects ${name} and spends the proof`, () => {
      const setup = fixture()
      const { authority, approval, context, installation, time, hooks } = setup
      const proof = authority.authorize(approval)
      const original = { ...context }
      context.now = time.now // A stale caller timestamp cannot extend the approval.
      let seen = 0
      hooks.inspect = () => { seen++; hooks.change?.() }
      change(setup)
      assert.throws(() => authority.apply(proof, context, installation), error)
      assert.equal(seen, inspections)
      time.now = 19
      delete hooks.inspect
      assert.throws(() => authority.apply(proof, original, installation), /spent/)
      assert.equal(installation.installCount(), 1)
      assert.equal(installation.inspect().healthy, false)
    })
  }

  register('authority rejects proofs from another instance and copied proof objects', () => {
    const { authority, approval, context, installation } = fixture()
    const foreign = fixture().authority.authorize(approval)
    const local = authority.authorize(approval)
    assert.throws(() => authority.apply(foreign, context, installation), /unknown/)
    assert.throws(() => authority.apply({ ...local }, context, installation), /unknown/)
    assert.equal(installation.installCount(), 1)
  })

  register('authority rejects direction and downgrade approval mismatches at issuance', () => {
    const { authority, approval } = fixture()
    assert.throws(() => authority.authorize({ ...approval, direction: 'advance' }), /direction/)
    assert.throws(() => authority.authorize({ ...approval, allowDowngrade: false }), /downgrade/)
    assert.throws(() => authority.authorize({ ...approval, direction: 'rollforward' }), /downgrade/)
  })

  register('authority leaves a healthy installation intact', () => {
    const { authority, approval, context, installation } = fixture({ healthy: true })
    const proof = authority.authorize(approval)
    const before = installation.inspect()
    assert.throws(() => authority.apply(proof, context, installation), /unhealthy/)
    assert.throws(() => authority.apply(proof, context, installation), /spent/)
    assert.equal(installation.installCount(), 1)
    assert.deepEqual(installation.inspect(), before)
  })

  register('authority spends the proof when the recovery postcheck fails', () => {
    const { authority, approval, context, installation } = fixture({ failPostcheck: true })
    const proof = authority.authorize(approval)
    assert.throws(() => authority.apply(proof, context, installation), /postcheck/)
    assert.throws(() => authority.apply(proof, context, installation), /spent/)
    assert.equal(installation.installCount(), 2)
    assert.equal(installation.inspect().healthy, false)
  })
}

registerRecoveryAuthorityTests()
