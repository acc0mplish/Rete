import assert from 'node:assert/strict'
import test from 'node:test'
import { createSessionRecovery } from './adapter.mjs'

const start = 1_800_000_000_000
const denied = { status: 403, code: 'recovery-denied' }
const invalidProvider = { status: 400, code: 'invalid-recovery-provider' }
const prefix = '__Host-rete-session='
const reason = 'Synthetic delivery review'

function fixture({ provider = false } = {}) {
  let now = start
  const rows = new Map(['requester', 'reviewer', 'target'].map(id => [id, {
    organizationId: 'org', id, issuer: 'fixture', subject: id, label: id, role: 'admin',
    source: 'oidc', enabled: true, permissions: ['role.manage'], sites: ['site'],
    groups: ['group'], revision: 'rev-1', syncedAt: start,
  }]))
  const sessions = new Map()
  const audit = []
  const sends = []
  const auditHandler = { fn: null }
  const providerHandler = { fn: null }
  let serial = 0
  const token = () => (++serial).toString(36).padStart(43,'x')
  const directory = {
    list: () => [...rows.values()],
    resolve: ({ issuer, subject }) => [...rows.values()].find(row =>
      row.issuer === issuer && row.subject === subject) ?? null,
  }
  function authenticate(req) {
    const header = req?.headers?.cookie
    if (typeof header !== 'string') return null
    return sessions.get(header) ?? null
  }
  const recoveryProvider = provider ? {
    send(payload) {
      sends.push(payload)
      return providerHandler.fn ? providerHandler.fn(payload) : true
    },
  } : undefined
  const recovery = createSessionRecovery({
    directory, clock: () => now, authenticate,
    recoveryAudit(event) {
      audit.push(event)
      return auditHandler.fn ? auditHandler.fn(event) : true
    },
    ...(provider && { recoveryProvider }),
  })
  function signIn(id, { authTimeMs = now, mfa = true } = {}) {
    const cookie = prefix + token()
    sessions.set(cookie, { issuer: 'fixture', subject: id, mfa, authTimeMs })
    return { req: { headers: { cookie }, socket: { encrypted: true } }, cookie }
  }
  function approve() {
    const requester = signIn('requester')
    const reviewer = signIn('reviewer')
    const pending = recovery.request(requester.req, 'target', reason)
    const approval = recovery.approve(reviewer.req, pending.handle)
    return { requester, reviewer, pending, approval }
  }
  return {
    recovery, providerHandler, auditHandler, audit, sends, sessions,
    signIn, approve,
    rows: () => [...rows.values()],
    log: session => sessions.delete(session.cookie),
    update(id, changes) {
      rows.set(id, { ...rows.get(id), ...changes, syncedAt: changes.syncedAt ?? rows.get(id).syncedAt })
    },
    sync() { for (const [id, row] of rows) rows.set(id, { ...row, syncedAt: now }) },
    advance: ms => { now += ms },
  }
}

test('provider is optional and advisory finish is preserved', () => {
  const f = fixture()
  assert.deepEqual(Object.keys(f.recovery), ['request', 'approve', 'finish', 'cancel'])
  const { requester, approval } = f.approve()
  assert.deepEqual(f.recovery.finish(requester.req, approval.handle), { advisory: true, checkedAt: start })
})

test('invalid provider configuration fails closed', () => {
  const f = fixture()
  assert.throws(() => createSessionRecovery({
    directory: { list: () => f.rows(), resolve: () => null }, clock: () => start,
    authenticate: () => null, recoveryAudit: () => true, recoveryProvider: {},
  }), invalidProvider)
})

test('delivery consumes approval once, audits before one provider send and returns a tracking handle', async () => {
  const f = fixture({ provider: true })
  const { requester, reviewer, approval } = f.approve()
  const before = structuredClone(f.rows())
  const otherRequester = f.signIn('requester')
  await assert.rejects(f.recovery.deliver(otherRequester.req, approval.handle), denied)
  await assert.rejects(f.recovery.deliver(reviewer.req, approval.handle), denied)
  assert.equal(f.sends.length, 0)
  const result = await f.recovery.deliver(requester.req, approval.handle)
  assert.ok(Object.isFrozen(result))
  assert.deepEqual(Object.keys(result), ['handle', 'expiresAt'])
  assert.equal(result.expiresAt, approval.expiresAt)
  assert.notEqual(result.handle, approval.handle)
  assert.equal(typeof result.handle, 'string')
  assert.equal(f.sends.length, 1)
  assert.ok(Object.isFrozen(f.sends[0]))
  assert.deepEqual(f.sends[0], { issuer: 'fixture', subject: 'target', expiresAt: approval.expiresAt })
  assert.deepEqual(f.audit, [{
    action: 'recovery-reviewed', organizationId: 'org', targetId: 'target',
    requesterId: 'requester', reviewerId: 'reviewer', checkedAt: start,
  }])
  assert.ok(!Object.values(result).some(value => String(value).includes('fixture')))
  await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
  assert.throws(() => f.recovery.finish(requester.req, approval.handle), denied)
  assert.throws(() => f.recovery.finish(requester.req, result.handle), denied)
  assert.deepEqual(f.rows(), before)
})

test('pending provider delivery rejects other requests without poisoning the first send', async () => {
  const f = fixture({ provider: true })
  const { requester, approval } = f.approve()
  let release
  f.providerHandler.fn = () => new Promise(resolve => { release = resolve })
  const pending = f.recovery.deliver(requester.req, approval.handle)
  assert.equal(f.sends.length, 1)
  await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
  assert.throws(() => f.recovery.request(requester.req, 'target', 'other'), denied)
  release(true)
  const delivery = await pending
  assert.equal(delivery.expiresAt, approval.expiresAt)
  assert.equal(typeof delivery.handle, 'string')
  assert.equal(f.sends.length, 1)
  assert.deepEqual(f.audit.map(event => event.action), ['recovery-reviewed'])
  f.advance(1)
  const target = f.signIn('target')
  assert.deepEqual(f.recovery.confirm(target.req, delivery.handle), { confirmed: true })
  assert.equal(f.sends.length, 1)
})

test('IdP delivery requires an OIDC-sourced target administrator', async () => {
  for (const source of ['local', 'ldap']) {
    const f = fixture({ provider: true })
    f.update('target', { source })
    const { requester, approval } = f.approve()
    await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
    assert.equal(f.sends.length, 0)
    assert.deepEqual(f.audit, [])
    await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
  }
})

test('non-admin targets and failed audits or providers consume approval without issuing a handle', async () => {
  const viewer = fixture({ provider: true })
  viewer.update('target', { role: 'viewer' })
  const viewerFlow = viewer.approve()
  await assert.rejects(viewer.recovery.deliver(viewerFlow.requester.req, viewerFlow.approval.handle), denied)
  assert.equal(viewer.sends.length, 0)
  assert.deepEqual(viewer.audit, [])
  const disabled = fixture({ provider: true })
  const disabledFlow = disabled.approve()
  disabled.update('target', { enabled: false })
  await assert.rejects(disabled.recovery.deliver(disabledFlow.requester.req, disabledFlow.approval.handle), denied)
  assert.equal(disabled.sends.length, 0)
  assert.deepEqual(disabled.audit, [])
  for (const behavior of [() => false, () => undefined, () => { throw new Error('secret') },
    () => Promise.reject(new Error('secret'))]) {
    const f = fixture({ provider: true })
    const { requester, approval } = f.approve()
    f.providerHandler.fn = behavior
    await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
    assert.equal(f.sends.length, 1)
    assert.equal(f.audit.length, 1)
    await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
    assert.equal(f.sends.length, 1)
  }
  const audited = fixture({ provider: true })
  const { requester, approval } = audited.approve()
  audited.auditHandler.fn = event => event.action !== 'recovery-reviewed'
  await assert.rejects(audited.recovery.deliver(requester.req, approval.handle), denied)
  assert.equal(audited.sends.length, 0)
  assert.equal(audited.audit.length, 1)
  await assert.rejects(audited.recovery.deliver(requester.req, approval.handle), denied)
})

test('requester, reviewer and target are revalidated after provider success', async () => {
  for (const mutate of [
    f => f.update('requester', { enabled: false }),
    f => f.update('requester', { revision: 'rev-2' }),
    f => f.update('reviewer', { role: 'viewer' }),
    f => f.update('reviewer', { sites: [] }),
    f => f.update('target', { enabled: false }),
    f => f.update('target', { role: 'viewer' }),
    f => f.update('target', { revision: 'rev-2' }),
    f => { f.advance(600_000); f.sync() },
  ]) {
    const f = fixture({ provider: true })
    const { requester, approval } = f.approve()
    f.providerHandler.fn = () => { mutate(f); return true }
    await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
    assert.equal(f.sends.length, 1)
    assert.deepEqual(f.audit.map(event => event.action), ['recovery-reviewed'])
    await assert.rejects(f.recovery.deliver(requester.req, approval.handle), denied)
  }
})

test('confirmation needs a fresh later target session, audits once and changes nothing', async () => {
  const f = fixture({ provider: true })
  const { requester, approval } = f.approve()
  const delivery = await f.recovery.deliver(requester.req, approval.handle)
  f.advance(1)
  const other = f.signIn('reviewer')
  assert.throws(() => f.recovery.confirm(other.req, delivery.handle), denied)
  const target = f.signIn('target')
  const beforeRows = structuredClone(f.rows())
  const beforeSessions = structuredClone([...f.sessions])
  assert.throws(() => f.recovery.confirm({
    headers: { cookie: target.cookie }, socket: { encrypted: false },
  }, delivery.handle), denied)
  const result = f.recovery.confirm(target.req, delivery.handle)
  assert.deepEqual(result, { confirmed: true })
  assert.ok(Object.isFrozen(result))
  assert.throws(() => f.recovery.confirm(target.req, delivery.handle), denied)
  assert.equal(f.sends.length, 1)
  assert.deepEqual(f.audit, [{
    action: 'recovery-reviewed', organizationId: 'org', targetId: 'target',
    requesterId: 'requester', reviewerId: 'reviewer', checkedAt: start,
  }, {
    action: 'recovery-access-confirmed', organizationId: 'org', targetId: 'target',
    requesterId: 'requester', reviewerId: 'reviewer', checkedAt: start + 1,
  }])
  assert.deepEqual(f.rows(), beforeRows)
  assert.deepEqual([...f.sessions], beforeSessions)
  assert.ok(!JSON.stringify(f.audit).includes(delivery.handle))
})

test('confirmation requires fresh integer authTime and MFA on a session for the same target', async () => {
  for (const { advance, authTimeMs, mfa } of [
    { advance: 0, authTimeMs: start, mfa: true },
    { advance: 0, authTimeMs: start + 1, mfa: true },
    { advance: 1, authTimeMs: null, mfa: true },
    { advance: 1, authTimeMs: start + 1, mfa: false },
  ]) {
    const f = fixture({ provider: true })
    const { requester, approval } = f.approve()
    const delivery = await f.recovery.deliver(requester.req, approval.handle)
    if (advance) f.advance(advance)
    const target = f.signIn('target', { authTimeMs, mfa })
    assert.throws(() => f.recovery.confirm(target.req, delivery.handle), denied)
    assert.throws(() => f.recovery.confirm(target.req, delivery.handle), denied)
    assert.equal(f.sends.length, 1)
    assert.deepEqual(f.audit.map(event => event.action), ['recovery-reviewed'])
  }
})

test('confirmation rechecks live requester, reviewer and target authority', async () => {
  for (const mutate of [
    (f, { requester }) => f.log(requester),
    (f, { reviewer }) => f.log(reviewer),
    f => f.update('requester', { role: 'viewer' }),
    f => f.update('reviewer', { enabled: false }),
    f => f.update('target', { enabled: false }),
    f => f.update('target', { role: 'viewer' }),
    f => f.update('target', { revision: 'rev-2' }),
  ]) {
    const f = fixture({ provider: true })
    const { requester, reviewer, approval } = f.approve()
    const delivery = await f.recovery.deliver(requester.req, approval.handle)
    f.advance(1)
    const target = f.signIn('target')
    mutate(f, { requester, reviewer, target })
    assert.throws(() => f.recovery.confirm(target.req, delivery.handle), denied)
    assert.throws(() => f.recovery.confirm(target.req, delivery.handle), denied)
    assert.deepEqual(f.audit.map(event => event.action), ['recovery-reviewed'])
  }
})

test('confirmation audit failure or post-audit revocation denies and consumes the handle', async () => {
  const failing = fixture({ provider: true })
  let flow = failing.approve()
  let delivery = await failing.recovery.deliver(flow.requester.req, flow.approval.handle)
  failing.advance(1)
  const target = failing.signIn('target')
  failing.auditHandler.fn = event => event.action !== 'recovery-access-confirmed'
  assert.throws(() => failing.recovery.confirm(target.req, delivery.handle), denied)
  assert.throws(() => failing.recovery.confirm(target.req, delivery.handle), denied)
  assert.deepEqual(failing.audit.map(event => event.action), ['recovery-reviewed', 'recovery-access-confirmed'])

  for (const mutate of [
    f => f.update('requester', { groups: [] }),
    f => f.update('target', { revision: 'rev-2' }),
    (f, targetSession) => f.log(targetSession),
  ]) {
    const f = fixture({ provider: true })
    flow = f.approve()
    delivery = await f.recovery.deliver(flow.requester.req, flow.approval.handle)
    f.advance(1)
    const session = f.signIn('target')
    f.auditHandler.fn = () => { mutate(f, session); return true }
    assert.throws(() => f.recovery.confirm(session.req, delivery.handle), denied)
    assert.throws(() => f.recovery.confirm(session.req, delivery.handle), denied)
    assert.deepEqual(f.audit.map(event => event.action), ['recovery-reviewed', 'recovery-access-confirmed'])
  }
})

test('confirmation handles expire and share the pending handle capacity', async () => {
  const expired = fixture({ provider: true })
  const flow = expired.approve()
  const delivery = await expired.recovery.deliver(flow.requester.req, flow.approval.handle)
  expired.advance(600_000)
  expired.sync()
  const lateTarget = expired.signIn('target')
  assert.throws(() => expired.recovery.confirm(lateTarget.req, delivery.handle), denied)
  assert.deepEqual(expired.audit.map(event => event.action), ['recovery-reviewed'])

  const f = fixture({ provider: true })
  const requester = f.signIn('requester')
  const reviewer = f.signIn('reviewer')
  const first = f.recovery.request(requester.req, 'target', 'first')
  const approval = f.recovery.approve(reviewer.req, first.handle)
  for (let index = 1; index < 256; index++) f.recovery.request(requester.req, 'target', 'filler')
  const handle = await f.recovery.deliver(requester.req, approval.handle)
  assert.throws(() => f.recovery.request(requester.req, 'target', 'overflow'), denied)
  f.advance(1)
  const freshTarget = f.signIn('target')
  assert.deepEqual(f.recovery.confirm(freshTarget.req, handle.handle), { confirmed: true })
  assert.ok(f.recovery.request(requester.req, 'target', 'replacement').handle)
})
