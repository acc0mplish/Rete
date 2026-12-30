import assert from 'node:assert/strict'
import test from 'node:test'
import { setup } from './life-fixture.mjs'

const denied = { status: 403, code: 'recovery-denied' }
const reason = 'Synthetic lifetime review'
const lifetime = 600_000
const capacity = 256

test('signed recovery bounds active handles and admits a replacement after expiry and sync', async t => {
  const audit = []
  const { recovery, signedRequest, advance, sync, time } = await setup(t, event => {
    audit.push(event)
    return true
  })
  const requester = await signedRequest('requester')
  const reviewer = await signedRequest('reviewer')
  const requestReview = () => recovery.request(requester, 'target', reason)
  const handles = new Set()
  for (let index = 0; index < capacity; index++) {
    const pending = requestReview()
    assert.equal(pending.requestedAt, time())
    assert.equal(pending.expiresAt, time() + lifetime)
    handles.add(pending.handle)
  }
  assert.equal(handles.size, capacity)
  assert.throws(requestReview, denied)

  const [toApprove, expiredPending] = handles
  const expiredApproval = recovery.approve(reviewer, toApprove)
  assert.throws(requestReview, denied)

  advance(lifetime + 1)
  assert.throws(requestReview, denied)
  sync()

  const replacement = requestReview()
  assert.equal(replacement.requestedAt, time())
  assert.equal(replacement.expiresAt, time() + lifetime)
  assert.equal(handles.has(replacement.handle), false)
  assert.notEqual(replacement.handle, expiredApproval.handle)
  assert.throws(() => recovery.approve(reviewer, expiredPending), denied)
  assert.throws(() => recovery.cancel(requester, expiredPending), denied)
  assert.throws(() => recovery.finish(requester, expiredApproval.handle), denied)
  assert.deepEqual(audit, [])

  const approval = recovery.approve(reviewer, replacement.handle)
  assert.deepEqual(recovery.finish(requester, approval.handle), { advisory: true, checkedAt: time() })
  assert.deepEqual(audit, [{
    action: 'recovery-reviewed', organizationId: 'synthetic-org', requesterId: 'requester',
    reviewerId: 'reviewer', targetId: 'target', checkedAt: time(),
  }])
})

test('same-label signed principals stay distinct across reviewer revalidation', async t => {
  const label = 'shared-admin@example.invalid'
  const audit = []
  const { recovery, signedRequest, sync, snapshot, time } = await setup(t, event => {
    audit.push(event)
    return true
  }, { labels: { requester: label, reviewer: label } })
  const [requesterRow, reviewerRow] = ['requester', 'reviewer'].map(id =>
    snapshot().rows.find(row => row.id === id))
  assert.equal(requesterRow.label, label)
  assert.equal(reviewerRow.label, label)
  assert.equal(requesterRow.issuer, reviewerRow.issuer)
  assert.notEqual(requesterRow.subject, reviewerRow.subject)

  const requester = await signedRequest('requester')
  const reviewer = await signedRequest('reviewer')
  const pending = recovery.request(requester, 'target', reason)
  assert.throws(() => recovery.approve(requester, pending.handle), denied)
  const approval = recovery.approve(reviewer, pending.handle)
  assert.throws(() => recovery.finish(reviewer, approval.handle), denied)

  sync('reviewer')
  sync()
  const currentReviewer = await signedRequest('reviewer')
  assert.throws(() => recovery.finish(requester, approval.handle), denied)
  assert.deepEqual(audit, [])

  const next = recovery.request(requester, 'target', reason)
  assert.throws(() => recovery.approve(reviewer, next.handle), denied)
  const currentApproval = recovery.approve(currentReviewer, next.handle)
  assert.deepEqual(recovery.finish(requester, currentApproval.handle), { advisory: true, checkedAt: time() })
  assert.deepEqual(audit.map(({ requesterId, reviewerId }) => ({ requesterId, reviewerId })), [
    { requesterId: 'requester', reviewerId: 'reviewer' },
  ])
})
