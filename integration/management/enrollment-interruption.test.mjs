import assert from 'node:assert/strict'
import test from 'node:test'
import { resumeFixture } from './enrollment-resume-fixture.mjs'

for (const [stage, hasIntent, checks] of [
  ['issue-response', false, 0],
  ['before-save', false, 0],
  ['before-request', true, 1],
]) {
  test(`restart after ${stage} never turns issuance into consumption`, async t => {
    const f = resumeFixture(t)
    await f.interrupt(stage)
    f.restart()
    assert.equal(Boolean(f.readIntent()), hasIntent)
    assert.deepEqual(await f.resume(), {
      state: 'pending', reason: hasIntent ? 'consumption-unconfirmed' : 'trust-unconfirmed', consumed: null,
    })
    assert.deepEqual(f.calls, { issue: 1, check: checks, commit: 0 })
    assert.deepEqual(f.audit(), ['issued'])
    assert.deepEqual(f.counts(), { installations: 0, receipts: 0 })
    assert.equal(f.unexpected.mock.callCount(), 0)
    f.assertSilent()
  })
}

test('restart uses only the matched consumption committed before the response was lost', async t => {
  const f = resumeFixture(t)
  assert.deepEqual(await f.interrupt('after-commit'), {
    state: 'pending', reason: 'consumption-unconfirmed', consumed: null,
  })
  assert.deepEqual(f.calls, { issue: 1, check: 1, commit: 1 })
  assert.deepEqual(f.audit(), ['issued', 'consumed'])
  f.restart()
  const intent = f.readIntent()
  assert.deepEqual(Object.keys(intent).sort(), ['attemptedAt', 'binding', 'issuance'])
  assert.deepEqual(Object.keys(intent.binding).sort(),
    ['expiresAt', 'generation', 'id', 'issuedAt', 'organizationId', 'revision', 'siteId', 'spkiSha256'])
  assert.deepEqual(Object.keys(intent.issuance).sort(), ['expiresAt', 'issuedAt', 'verifiedAt'])
  assert.deepEqual(await f.resume(), { state: 'pending', reason: 'registration-unconfirmed', consumed: true })
  t.mock.timers.tick(1)
  assert.deepEqual(await f.resume({}, { ...intent, attemptedAt: Date.now() }), {
    state: 'pending', reason: 'consumption-unconfirmed', consumed: null,
  })
  assert.deepEqual(f.counts(), { installations: 0, receipts: 0 })
  assert.deepEqual(f.audit(), ['issued', 'consumed'])
  assert.equal(f.unexpected.mock.callCount(), 0)
  f.assertSilent()
})
