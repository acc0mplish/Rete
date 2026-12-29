import assert from 'node:assert/strict'
import test from 'node:test'
import { operator } from './enrollment-fleet-fixture.mjs'
import { resumeFixture } from './enrollment-resume-fixture.mjs'
import { signedBootstrap } from './installer-trust-fixture.mjs'

const trustPending = { state: 'pending', reason: 'trust-unconfirmed', consumed: null }
const consumptionPending = { state: 'pending', reason: 'consumption-unconfirmed', consumed: null }

test('committed registration and first receipt survive repeated restart without duplicate writes', async t => {
  const f = resumeFixture(t)
  await f.interrupt('after-commit')
  f.install()
  f.restart()
  assert.deepEqual(await f.resume(), {
    state: 'pending', reason: 'first-report-unconfirmed', consumed: true,
  })
  assert.deepEqual(f.counts(), { installations: 1, receipts: 0 })
  t.mock.timers.tick(1)
  f.report()
  const completed = { state: 'completed', consumed: true,
    firstReceipt: { generation: 1, sequence: 1, receivedAt: new Date().toISOString() } }
  for (let restart = 0; restart < 2; restart++) {
    f.restart()
    assert.deepEqual(await f.resume(), completed)
  }
  assert.deepEqual(f.counts(), { installations: 1, receipts: 1 })
  assert.deepEqual(f.calls, { issue: 1, check: 1, commit: 1 })
  assert.deepEqual(f.audit(), ['issued', 'consumed'])
  assert.equal(f.unexpected.mock.callCount(), 0)
  f.assertSilent()
})

for (const change of ['revoke', 'replaceCandidate']) {
  test(`restart rejects committed consumption after ${change}`, async t => {
    const f = resumeFixture(t)
    await f.interrupt('after-commit')
    f.install()
    f.report()
    assert.equal(f[change]().state, change === 'revoke' ? 'revoked' : 'approved')
    f.restart()
    assert.deepEqual(await f.resume(), trustPending)
    assert.deepEqual(f.counts(), { installations: 1, receipts: 1 })
    assert.equal(f.unexpected.mock.callCount(), 0)
    f.assertSilent()
  })
}

test('consumption attached to a superseded proof cannot complete restart recovery', async t => {
  const f = resumeFixture(t)
  await f.interrupt('after-commit')
  f.install()
  f.report()
  const restart = f.registry()
  t.mock.timers.tick(1)
  const action = { action: 'challenge', revision: f.trust.revision }
  const old = f.entry.proof(restart.enrollmentProof(operator, f.id, action))
  const current = f.entry.proof(restart.enrollmentProof(operator, f.id, action))
  assert.throws(() => restart.enrollmentProof(operator, f.id, old), { status: 409 })
  assert.equal(restart.enrollmentProof(operator, f.id, current).state, 'verified')
  f.restart()
  assert.deepEqual(await f.resume(), consumptionPending)
  assert.deepEqual(f.audit(), ['issued', 'consumed'])
  assert.equal(f.unexpected.mock.callCount(), 0)
  f.assertSilent()
})

test('saved intent cannot migrate to another organization, device key, or installation generation', async t => {
  const f = resumeFixture(t)
  await f.interrupt('after-commit')
  f.install({ ...f.entry.device, generation: 2 })
  f.restart()
  assert.deepEqual(await f.resume(), {
    state: 'pending', reason: 'registration-unconfirmed', consumed: true,
  })
  for (const binding of [
    { organizationId: 'another-org' },
    { id: f.other.asset.id },
    { siteId: 'another-site' },
    { generation: 2 },
  ]) {
    const { binding: saved, ...intent } = f.readIntent()
    assert.deepEqual(await f.resume({}, { ...intent, binding: { ...saved, ...binding } }), trustPending)
  }
  assert.deepEqual(await f.resume({ deviceSpki: f.other.check({}).publicKey }), trustPending)
  assert.equal(f.unexpected.mock.callCount(), 0)
  assert.deepEqual(f.counts(), { installations: 1, receipts: 0 })
  f.assertSilent()
})

test('a currently signed package for a new generation cannot claim the old intent', async t => {
  const f = resumeFixture(t)
  await f.interrupt('after-commit')
  f.restart()
  const trust = { ...f.trust, generation: 2 }
  const { source } = signedBootstrap(trust, f.issuer)
  assert.deepEqual(await f.resume({ source, readTrust: () => trust }), trustPending)
  assert.equal(f.unexpected.mock.callCount(), 0)
})

test('first receipt from before consumption leaves recovery pending', async t => {
  const f = resumeFixture(t)
  f.install()
  f.report()
  t.mock.timers.tick(1)
  await f.interrupt('after-commit')
  f.restart()
  assert.deepEqual(await f.resume(), {
    state: 'pending', reason: 'first-report-unconfirmed', consumed: true,
  })
  assert.deepEqual(f.counts(), { installations: 1, receipts: 1 })
  assert.equal(f.unexpected.mock.callCount(), 0)
  f.assertSilent()
})

test('approval revoked during registration lookup prevents a completed recovery', async t => {
  const f = resumeFixture(t)
  await f.interrupt('after-commit')
  f.install()
  f.report()
  f.restart()
  assert.deepEqual(await f.resume({
    readRegistration() {
      f.revoke()
      return { ...f.trust, fingerprint: f.entry.device.fingerprint }
    },
  }), trustPending)
  assert.equal(f.unexpected.mock.callCount(), 0)
})
