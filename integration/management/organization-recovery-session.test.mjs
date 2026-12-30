import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthenticatedOrganizationConsole } from './organization/oidc-console.mjs'
import { fixture, incoming, origin, request } from './organization/oidc-fixture.mjs'
import { setup } from './organization/recovery-session/life-fixture.mjs'
import './organization/recovery-session/lifetime.test.mjs'
import './organization/recovery-session/negative.test.mjs'

const denied = { status: 403 }
const reason = 'Synthetic review only'

test('recovery is absent until explicitly configured', async t => {
  const { options } = await fixture(t)
  const integration = await createAuthenticatedOrganizationConsole(options)
  assert.deepEqual(Object.keys(integration), ['handle', 'console'])
})

test('signed admins review a third admin once without changing directory or sessions', async t => {
  const audit = []
  const { recovery, signedRequest, snapshot, time, handle, console: organization } = await setup(t, event => {
    audit.push(event)
    return true
  })
  const a = await signedRequest('requester')
  const b = await signedRequest('reviewer')
  const target = await signedRequest('target')
  const before = snapshot()
  const originalCookie = a.headers.cookie
  a.headers.cookie += '; unrelated=ignored'
  const pending = recovery.request(a, 'target', reason)
  assert.deepEqual(pending, { handle: pending.handle, requestedAt: time(), expiresAt: time() + 600_000 })
  a.headers.cookie = target.headers.cookie
  assert.throws(() => recovery.approve(a, pending.handle), denied)
  const approved = recovery.approve(b, pending.handle)
  assert.deepEqual(approved, { handle: approved.handle, approvedAt: time(), expiresAt: pending.expiresAt })
  assert.notEqual(approved.handle, pending.handle)
  const original = incoming('GET', '/', { cookie: originalCookie })
  const replacement = await signedRequest('requester')
  assert.throws(() => recovery.finish(replacement, approved.handle), denied)
  assert.throws(() => recovery.cancel(replacement, approved.handle), denied)
  assert.throws(() => recovery.finish(original, pending.handle), denied)
  assert.throws(() => recovery.finish({ ...original, socket: { encrypted: false } }, approved.handle), denied)
  assert.deepEqual(recovery.finish(original, approved.handle), { advisory: true, checkedAt: time() })
  assert.throws(() => recovery.finish(original, approved.handle), denied)
  assert.deepEqual(audit, [{
    action: 'recovery-reviewed', organizationId: 'synthetic-org', requesterId: 'requester',
    reviewerId: 'reviewer', targetId: 'target', checkedAt: time(),
  }])
  assert.deepEqual(snapshot(), before)
  for (const req of [original, replacement, b, target]) assert.ok(await organization.open(req))
  assert.equal(await handle(incoming('POST', '/auth/recovery'), {}), false)
})

test('requester login can cancel pending and approved handles', async t => {
  const { recovery, signedRequest } = await setup(t, () => assert.fail('unexpected audit'))
  const a = await signedRequest('requester')
  const b = await signedRequest('reviewer')
  const pending = recovery.request(a, 'target', reason)
  assert.throws(() => recovery.cancel(b, pending.handle), denied)
  assert.equal(recovery.cancel(a, pending.handle), undefined)
  assert.throws(() => recovery.approve(b, pending.handle), denied)
  const second = recovery.request(a, 'target', reason)
  const approved = recovery.approve(b, second.handle)
  assert.equal(recovery.cancel(a, approved.handle), undefined)
  assert.throws(() => recovery.finish(a, approved.handle), denied)
})

test('self-target and requests without an independent eligible administrator are denied', async t => {
  const { recovery, signedRequest, sync } = await setup(t, () => assert.fail('unexpected audit'))
  const a = await signedRequest('requester')
  assert.throws(() => recovery.request(a, 'requester', reason), denied)
  sync('reviewer')
  assert.throws(() => recovery.request(a, 'target', reason), denied)
})

test('both original logins and directory memberships remain live requirements', async t => {
  const { recovery, signedRequest, sync, handle } = await setup(t, () => assert.fail('unexpected audit'))
  const a = await signedRequest('requester')
  const b = await signedRequest('reviewer')
  const pending = recovery.request(a, 'target', reason)
  sync('requester')
  assert.throws(() => recovery.approve(b, pending.handle), denied)
  sync()
  const current = await signedRequest('requester')
  const next = recovery.request(current, 'target', reason)
  const approved = recovery.approve(b, next.handle)
  const logout = incoming('POST', '/auth/logout', { origin, cookie: b.headers.cookie })
  assert.equal((await request(handle, logout)).status, 204)
  await signedRequest('reviewer')
  assert.throws(() => recovery.finish(current, approved.handle), denied)
})

test('audit must explicitly succeed and a failed completion consumes its approval', async t => {
  let receipt
  let calls = 0
  const { recovery, signedRequest, snapshot } = await setup(t, () => {
    calls++
    return receipt
  })
  const a = await signedRequest('requester')
  const b = await signedRequest('reviewer')
  const before = snapshot()
  for (const invalid of [undefined, false, 'true', Promise.resolve(true)]) {
    receipt = invalid
    const pending = recovery.request(a, 'target', reason)
    const approved = recovery.approve(b, pending.handle)
    assert.throws(() => recovery.finish(a, approved.handle), denied)
    receipt = true
    assert.throws(() => recovery.finish(a, approved.handle), denied)
  }
  assert.equal(calls, 4)
  assert.deepEqual(snapshot(), before)
})

test('caught audit reentry still denies completion and consumes the approval', async t => {
  let reenter
  let calls = 0
  const { recovery, signedRequest } = await setup(t, () => {
    calls++
    assert.throws(reenter, denied)
    return true
  })
  const a = await signedRequest('requester')
  const b = await signedRequest('reviewer')
  const pending = recovery.request(a, 'target', reason)
  const approved = recovery.approve(b, pending.handle)
  reenter = () => recovery.request(a, 'target', reason)
  assert.throws(() => recovery.finish(a, approved.handle), denied)
  assert.throws(() => recovery.finish(a, approved.handle), denied)
  assert.equal(calls, 1)
})
