import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, fixture, incoming } from '../oidc-fixture.mjs'

const signedMfa = ['pwd', 'mfa']
const grants = ['member.read', 'role.manage']
const reason = 'Synthetic signed recovery'

function denied(error) {
  assert.equal(error?.status, 403)
  assert.equal(error?.code, 'recovery-denied')
  return true
}

async function refused(run) {
  await assert.rejects(async () => run(), denied)
}

async function setup(t) {
  const { options, login } = await fixture(t)
  const { config } = options
  const { issuer } = config.oidc
  const organizationId = config.organization.id
  config.members = ['requester', 'reviewer', 'target'].map(id => ({
    id, issuer, subject: id + '-subject', label: id, role: 'admin', sites: ['s1'],
  }))
  const accounts = config.members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc', groups: ['group-1'],
    permissions: [...grants],
  }))
  let now = Date.now() - 5000
  const time = () => now
  const advance = milliseconds => { now += milliseconds }
  const directory = createOrganizationDirectory({ organizationId, accounts, clock: time })
  directory.syncOidc({
    organizationId, issuer, at: ++now,
    records: accounts.map(({ subject }) => ({ subject, active: true })),
  })
  const sends = []
  let dispatchAt
  const recoveryProvider = {
    async send({ issuer: sentIssuer, subject, expiresAt }) {
      dispatchAt = time()
      sends.push({ issuer: sentIssuer, subject, expiresAt })
      return true
    },
  }
  const integration = await createAuthenticatedOrganizationConsole({
    ...options, directory, clock: time, recoveryAudit: () => true, recoveryProvider,
  })
  async function signedRequest(id, authTime) {
    const response = await login(
      integration.handle, id + '-subject', signedMfa, {}, authTime)
    assert.equal(response.tokenIssued, true)
    assert.equal(response.status, 302)
    const cookie = cookiePair(response.headers['set-cookie'], '__Host-rete-session')
    return incoming('GET', '/', { cookie })
  }
  const snapshot = () => structuredClone({ members: config.members, rows: directory.list() })
  return {
    ...integration, config, issuer, organizationId, time, advance, signedRequest,
    snapshot, sends, dispatchAt: () => dispatchAt,
  }
}

async function approvedDelivery(f) {
  const requester = await f.signedRequest('requester')
  const reviewer = await f.signedRequest('reviewer')
  const pending = await f.recovery.request(requester, 'target', reason)
  const approved = await f.recovery.approve(reviewer, pending.handle)
  const confirmation = await f.recovery.deliver(requester, approved.handle)
  return { requester, reviewer, pending, approved, confirmation }
}

function freshAuthTime(f) {
  const authTime = Math.floor(f.time() / 1000)
  assert.ok(authTime * 1000 > f.dispatchAt(), 'signed auth_time must follow dispatch')
  assert.ok(authTime <= Math.floor(Date.now() / 1000), 'signed auth_time must not be future')
  return authTime
}

test('fresh target signed MFA confirms delivered recovery exactly once and preserves roster', async t => {
  const f = await setup(t)
  const before = f.snapshot()
  const { requester, approved, confirmation } = await approvedDelivery(f)
  assert.equal(f.sends.length, 1)
  assert.equal(f.sends[0].issuer, f.issuer)
  assert.equal(f.sends[0].subject, 'target-subject')
  assert.equal(f.sends[0].expiresAt, confirmation.expiresAt)
  assert.equal(typeof confirmation.handle, 'string')
  assert.ok(confirmation.handle.length > 0)
  assert.notEqual(confirmation.handle, approved.handle)
  assert.ok(confirmation.expiresAt > f.time())

  f.advance(2000)
  const freshTarget = await f.signedRequest('target', freshAuthTime(f))
  const result = await f.recovery.confirm(freshTarget, confirmation.handle)
  assert.equal(result?.confirmed, true)
  await refused(() => f.recovery.confirm(freshTarget, confirmation.handle))

  assert.deepEqual(f.snapshot(), before)
  const session = await f.console.open(requester)
  const review = await f.console.review(session)
  assert.equal(review.organizationId, f.organizationId)
  assert.equal(review.principalId, 'requester')
  assert.deepEqual(review.rows.map(row => row.id).sort(), ['requester', 'reviewer', 'target'])
  const targetSession = await f.console.open(freshTarget)
  assert.equal((await f.console.review(targetSession)).principalId, 'target')
})

test('confirmation refuses a target login from before dispatch', async t => {
  const f = await setup(t)
  const requester = await f.signedRequest('requester')
  const reviewer = await f.signedRequest('reviewer')
  const oldAuthTime = Math.floor(f.time() / 1000)
  const oldTarget = await f.signedRequest('target', oldAuthTime)
  const pending = await f.recovery.request(requester, 'target', reason)
  const approved = await f.recovery.approve(reviewer, pending.handle)
  const confirmation = await f.recovery.deliver(requester, approved.handle)
  assert.ok(oldAuthTime * 1000 <= f.dispatchAt())

  f.advance(2000)
  await refused(() => f.recovery.confirm(oldTarget, confirmation.handle))
})

test('confirmation requires a fresh login for the target signed subject', async t => {
  const f = await setup(t)
  const { confirmation } = await approvedDelivery(f)
  f.advance(2000)

  const freshRequester = await f.signedRequest('requester', freshAuthTime(f))
  await refused(() => f.recovery.confirm(freshRequester, confirmation.handle))
})
