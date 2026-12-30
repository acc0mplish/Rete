import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuth } from '../../auth.mjs'
import { cookiePair, incoming, origin, request } from '../oidc-fixture.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'

const revisionHeader = 'x-rete-session-revision'

async function setup(t) {
  const { options: { config }, login } = await signedIssuer(t)
  const auth = await createAuth(config)
  async function signIn(id = 'admin', amr = ['pwd', 'mfa'], previousCookie) {
    const member = config.members.find(entry => entry.id === id)
    const response = await login((req, res) => {
      if (previousCookie) req.headers.cookie = [req.headers.cookie, previousCookie].filter(Boolean).join('; ')
      return auth.handle(req, res)
    }, member.subject, amr)
    assert.equal(response.tokenIssued, true)
    assert.equal(response.status, 302)
    const cookie = cookiePair(response.headers['set-cookie'], '__Host-rete-session')
    const req = incoming('GET', '/', { cookie })
    return { cookie, req, revision: auth.sessionRevision(req), observe: auth.observeLogin(req) }
  }
  return { auth, config, signIn }
}

test('login observer exposes only frozen session metadata and never rereads the request', async t => {
  const { auth, config, signIn } = await setup(t)
  config.members[0].privateFixture = 'synthetic-private-member-field'
  const { cookie, req, revision, observe } = await signIn()
  const other = await signIn()
  assert.notEqual(other.revision, revision)
  assert.equal(auth.observeLogin(incoming('GET', '/', { [revisionHeader]: revision })), null)
  assert.equal(auth.observeLogin(incoming('GET', '/', { cookie: cookie + '; ' + cookie })), null)
  assert.equal(auth.observeLogin({ ...req, socket: { encrypted: false } }), null)
  Object.defineProperty(req.headers, 'cookie', {
    get() { assert.fail('observer accessed the original request') },
  })
  const snapshot = observe(other.req)
  assert.deepEqual(snapshot, {
    revision,
    member: { issuer: config.oidc.issuer, subject: 'admin-subject', id: 'admin', role: 'admin', sites: ['s1'] },
  })
  assert.ok(Object.isFrozen(observe))
  assert.deepEqual(Object.keys(observe), [])
  for (const value of [snapshot, snapshot.member, snapshot.member.sites]) assert.ok(Object.isFrozen(value))
  assert.ok(!JSON.stringify(snapshot).includes(cookie.split('=')[1]))
})

test('logout, replacement and other-login revocation invalidate only the targeted observers', async t => {
  const { auth, signIn } = await setup(t)
  const first = await signIn()
  const second = await signIn()
  const replacement = await signIn('admin', ['pwd', 'mfa'], first.cookie)
  assert.equal(first.observe(), null)
  assert.equal(second.observe()?.revision, second.revision)
  assert.equal(replacement.observe()?.revision, replacement.revision)

  const current = incoming('GET', '/', { cookie: replacement.cookie, [revisionHeader]: replacement.revision })
  const list = auth.myLogins(current, null, () => {})
  assert.equal(list.otherCount, 1)
  assert.equal(auth.myLogins(current, list.revision, () => {}).revokedCount, 1)
  assert.equal(second.observe(), null)
  assert.equal(replacement.observe()?.revision, replacement.revision)

  const logout = await request(auth.handle, incoming('POST', '/auth/logout', {
    origin, cookie: replacement.cookie, [revisionHeader]: replacement.revision,
  }))
  assert.equal(logout.status, 204)
  assert.equal(replacement.observe(), null)
})

test('observer rechecks MFA, membership and the login deadline', async t => {
  const { config, signIn } = await setup(t)
  const viewer = await signIn('viewer', ['pwd'])
  const viewerMember = config.members.find(entry => entry.id === 'viewer')
  assert.equal(viewer.observe()?.member.role, 'viewer')
  viewerMember.role = 'admin'
  assert.equal(viewer.observe(), null)
  viewerMember.role = 'viewer'
  assert.equal(viewer.observe(), null)

  const removed = await signIn()
  const [admin] = config.members.splice(0, 1)
  assert.equal(removed.observe(), null)
  config.members.unshift(admin)
  assert.equal(removed.observe(), null)

  const expiring = await signIn()
  assert.equal(expiring.observe()?.revision, expiring.revision)
  const now = Date.now()
  const clock = t.mock.method(Date, 'now', () => now + 1_800_001)
  try {
    assert.equal(expiring.observe(), null)
  } finally {
    clock.mock.restore()
  }
  assert.equal(expiring.observe(), null)
})
