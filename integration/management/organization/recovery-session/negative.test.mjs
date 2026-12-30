import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { incoming, origin, request } from '../oidc-fixture.mjs'
import { fixture } from './negative-fixture.mjs'

const enc = cookie => incoming('GET', '/', { cookie })
function rejected(run) {
  assert.throws(run, { status: 403, code: 'recovery-denied' })
}
async function wired(t, recoveryAudit = () => true) {
  const f = await fixture(t)
  return { f, ...(await createAuthenticatedOrganizationConsole({ ...f.options, recoveryAudit })) }
}
async function pair(f, handle) {
  return [await f.signIn(handle, 'A'), await f.signIn(handle, 'B')]
}
async function logout(handle, cookie) {
  assert.equal((await request(handle, incoming('POST', '/auth/logout', { origin, cookie }))).status, 204)
}
async function requestRejected(t, mutate) {
  const { f, handle, recovery } = await wired(t)
  mutate(f)
  const [cookieA] = await pair(f, handle)
  rejected(() => recovery.request(enc(cookieA), f.ids.T, 'synthetic rejection'))
}
test('default integration has no recovery key and keeps standard authorization', async t => {
  const f = await fixture(t)
  const integration = await createAuthenticatedOrganizationConsole(f.options)
  assert.deepEqual(Object.keys(integration).sort(), ['console', 'handle'])
  const cookie = await f.signIn(integration.handle, 'A')
  const session = await integration.console.open(enc(cookie))
  assert.equal((await integration.console.review(session)).principalId, f.ids.A)
  const res = { headers: {}, setHeader() {}, writeHead() { return this }, end() {} }
  assert.equal(await integration.handle(incoming('GET', '/recovery', { cookie }), res), false)
  await assert.rejects(createAuthenticatedOrganizationConsole({ ...f.options, recoveryAudit: 'no' }),
    error => Number.isInteger(error?.status) && error.status === 400)
})
test('signed requester and reviewer complete an audited advisory recovery unchanged', async t => {
  const events = []
  const { f, handle, recovery } = await wired(t, event => { events.push(event); return true })
  const [cookieA, cookieB] = await pair(f, handle)
  const before = f.list()
  const reason = 'synthetic recovery reason'
  const ticket = recovery.request(enc(cookieA), f.ids.T, reason)
  assert.deepEqual(Object.keys(ticket).sort(), ['expiresAt', 'handle', 'requestedAt'])
  assert.equal(ticket.requestedAt, f.clock())
  assert.equal(ticket.expiresAt, ticket.requestedAt + 600_000)
  const approved = recovery.approve(enc(cookieB), ticket.handle)
  assert.deepEqual(Object.keys(approved).sort(), ['approvedAt', 'expiresAt', 'handle'])
  assert.notEqual(approved.handle, ticket.handle)
  assert.equal(approved.expiresAt, ticket.expiresAt)
  assert.equal(approved.approvedAt, f.clock())
  rejected(() => recovery.approve(enc(cookieB), ticket.handle))
  rejected(() => recovery.finish(enc(cookieA), ticket.handle))
  const receipt = recovery.finish(enc(cookieA), approved.handle)
  assert.deepEqual(receipt, { advisory: true, checkedAt: f.clock() })
  assert.deepEqual(f.list(), before)
  assert.deepEqual(events, [{
    action: 'recovery-reviewed', organizationId: f.options.config.organization.id,
    targetId: f.ids.T, requesterId: f.ids.A, reviewerId: f.ids.B, checkedAt: f.clock(),
  }])
  const encoded = JSON.stringify([ticket, approved, receipt])
  for (const secret of [cookieA, cookieB, reason, f.ids.A, f.ids.B, f.ids.T,
    f.subjects.A, f.subjects.B, f.subjects.T, f.issuer, 'synthetic-access-token']) {
    assert.equal(encoded.includes(secret), false)
  }
  rejected(() => recovery.finish(enc(cookieA), approved.handle))
  rejected(() => recovery.cancel(enc(cookieA), approved.handle))
})
test('recovery enforces encrypted transport and current requester login', async t => {
  const { f, handle, recovery } = await wired(t)
  const [cookieA, cookieB] = await pair(f, handle)
  for (const req of [
    { ...enc(cookieA), socket: { encrypted: false } },
    { ...enc(cookieA), socket: {} },
    incoming('GET', '/'),
    incoming('GET', '/', { cookie: 'wrong=value' }),
  ]) rejected(() => recovery.request(req, f.ids.T, 'synthetic reason'))
  const ticket = recovery.request(enc(cookieA), f.ids.T, 'synthetic reason')
  rejected(() => recovery.approve({ ...enc(cookieB), socket: { encrypted: false } }, ticket.handle))
  const approved = recovery.approve(enc(cookieB), ticket.handle)
  rejected(() => recovery.finish({ ...enc(cookieA), socket: { encrypted: false } }, approved.handle))
  rejected(() => recovery.finish(enc(cookieB), approved.handle))
  rejected(() => recovery.cancel(enc(cookieB), approved.handle))
  assert.equal(recovery.cancel(enc(cookieA), approved.handle), undefined)
  rejected(() => recovery.finish(enc(cookieA), approved.handle))
})
test('self requests and requester or target reviews are refused', async t => {
  const { f, handle, recovery } = await wired(t)
  const cookieA = await f.signIn(handle, 'A')
  const cookieB = await f.signIn(handle, 'B')
  const cookieT = await f.signIn(handle, 'T')
  rejected(() => recovery.request(enc(cookieA), f.ids.A, 'self request'))
  const ticket = recovery.request(enc(cookieA), f.ids.T, 'independent review')
  rejected(() => recovery.approve(enc(cookieA), ticket.handle))
  rejected(() => recovery.approve(enc(cookieT), ticket.handle))
  assert.ok(recovery.approve(enc(cookieB), ticket.handle).handle)
})
test('sole admin, denied manager role and stale sync are refused', async t => {
  await requestRejected(t, f => { f.update('B', { role: 'viewer' }); f.update('T', { role: 'viewer' }) })
  await requestRejected(t, f => f.update('B', { permissions: ['member.read'] }))
  await requestRejected(t, f => f.tick(300_001))
  const { f, handle, recovery } = await wired(t)
  const [cookieA, cookieB] = await pair(f, handle)
  const ticket = recovery.request(enc(cookieA), f.ids.T, 'stale finish')
  const approved = recovery.approve(enc(cookieB), ticket.handle)
  f.tick(300_001)
  rejected(() => recovery.finish(enc(cookieA), approved.handle))
})
test('swapping requester or reviewer role or group revokes open reviews', async t => {
  for (const [key, patch] of [
    ['A', { role: 'viewer' }], ['A', { groups: ['outside-group'] }],
    ['B', { role: 'viewer' }], ['B', { groups: ['outside-group'] }],
  ]) {
    const { f, handle, recovery } = await wired(t)
    const [cookieA, cookieB] = await pair(f, handle)
    const ticket = recovery.request(enc(cookieA), f.ids.T, 'role swap')
    const approved = recovery.approve(enc(cookieB), ticket.handle)
    const unchanged = f.list().filter(row => row.id !== f.ids[key])
    f.update(key, patch)
    for (const row of unchanged) {
      assert.equal(f.list().find(current => current.id === row.id)?.revision, row.revision)
    }
    rejected(() => recovery.finish(enc(cookieA), approved.handle))
  }
})
test('new login and logout cannot redeem requester handles', async t => {
  {
    const { f, handle, recovery } = await wired(t)
    const [cookieA, cookieB] = await pair(f, handle)
    const ticket = recovery.request(enc(cookieA), f.ids.T, 'new login')
    const approved = recovery.approve(enc(cookieB), ticket.handle)
    const replacement = await f.signIn(handle, 'A')
    assert.notEqual(replacement, cookieA)
    rejected(() => recovery.finish(enc(replacement), approved.handle))
    rejected(() => recovery.cancel(enc(replacement), approved.handle))
    assert.equal(recovery.finish(enc(cookieA), approved.handle).advisory, true)
  }
  for (const action of ['finish', 'cancel']) {
    const { f, handle, recovery } = await wired(t)
    const [cookieA, cookieB] = await pair(f, handle)
    const ticket = recovery.request(enc(cookieA), f.ids.T, 'logout')
    const target = action === 'finish' ? recovery.approve(enc(cookieB), ticket.handle) : ticket
    await logout(handle, cookieA)
    rejected(() => recovery[action](enc(cookieA), target.handle))
  }
})
test('reviews expire at exactly ten minutes despite fresh sync', async t => {
  for (const action of ['approve', 'finish']) {
    const { f, handle, recovery } = await wired(t)
    const [cookieA, cookieB] = await pair(f, handle)
    const ticket = recovery.request(enc(cookieA), f.ids.T, 'review expiry')
    const target = action === 'approve' ? ticket : recovery.approve(enc(cookieB), ticket.handle)
    f.tick(600_000)
    f.sync()
    if (action === 'approve') rejected(() => recovery.approve(enc(cookieB), target.handle))
    else rejected(() => recovery.finish(enc(cookieA), target.handle))
  }
})
test('audit must explicitly return true and failures leak no details', async t => {
  const events = []
  {
    const { f, handle, recovery } = await wired(t, event => { events.push(event); return false })
    const [cookieA, cookieB] = await pair(f, handle)
    const ticket = recovery.request(enc(cookieA), f.ids.T, 'audit false')
    assert.equal(events.length, 0)
    const approved = recovery.approve(enc(cookieB), ticket.handle)
    assert.equal(events.length, 0)
    rejected(() => recovery.finish(enc(cookieA), approved.handle))
    assert.equal(events.length, 1)
    rejected(() => recovery.finish(enc(cookieA), approved.handle))
    assert.equal(events.length, 1)
  }
  const secret = 'synthetic-audit-secret-token'
  for (const audit of [() => undefined, () => Promise.resolve(true), () => { throw new Error(secret) }]) {
    const { f, handle, recovery } = await wired(t, audit)
    const [cookieA, cookieB] = await pair(f, handle)
    const ticket = recovery.request(enc(cookieA), f.ids.T, 'audit failure')
    const approved = recovery.approve(enc(cookieB), ticket.handle)
    assert.throws(() => recovery.finish(enc(cookieA), approved.handle), error => {
      assert.ok(Number.isInteger(error?.status) && error.status >= 400 && error.status < 600)
      assert.equal(JSON.stringify(error).includes(secret), false)
      assert.equal(String(error?.message).includes(secret), false)
      return true
    })
    rejected(() => recovery.finish(enc(cookieA), approved.handle))
  }
})
