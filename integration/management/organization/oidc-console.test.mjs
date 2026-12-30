import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuthenticatedOrganizationConsole } from './oidc-console.mjs'
import { cookiePair, fixture, incoming, origin, request } from './oidc-fixture.mjs'

const passwordOnly = ['pwd']
const verifiedMfa = ['pwd', 'mfa']
const denied = error => [401, 403].includes(error?.status)

function signedSession(response) {
  assert.equal(response.status, 302)
  assert.equal(response.headers.location, '/')
  return cookiePair(response.headers['set-cookie'], '__Host-rete-session')
}

const reviewRequest = cookie => incoming('GET', '/synthetic-organization-review', { cookie })

test('organization OIDC console requires an explicitly enabled admin MFA policy', async t => {
  const { options } = await fixture(t)
  const { config } = options
  const { requireAdminMfa, ...withoutPolicy } = config.oidc
  assert.equal(requireAdminMfa, true)
  for (const oidc of [withoutPolicy, { ...withoutPolicy, requireAdminMfa: false }]) {
    await assert.rejects(createAuthenticatedOrganizationConsole({ ...options, config: { ...config, oidc } }))
  }
})

test('actual OIDC callback denies password-only admin despite forged MFA fields', async t => {
  const { options, login, subject } = await fixture(t)
  const { handle } = await createAuthenticatedOrganizationConsole(options)
  const response = await login(handle, subject, passwordOnly, { mfa: 'true', amr: 'mfa', role: 'admin' })
  assert.equal(response.tokenIssued, true, 'fixture issued a signed ID token for this callback')
  assert.equal(response.status, 403)
  assert.equal(response.headers['set-cookie'], undefined)
})

test('signed admin MFA opens a scoped directory review and logout revokes its handle', async t => {
  const { options, login, subject } = await fixture(t, { configuredAdmin: { sites: [] } })
  const integration = await createAuthenticatedOrganizationConsole(options)
  assert.ok(Object.isFrozen(integration))
  const { handle, console: orgConsole } = integration
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  const session = await orgConsole.open(reviewRequest(cookie))
  const review = await orgConsole.review(session)
  assert.deepEqual(review, {
    organizationId: options.config.organization.id,
    principalId: 'admin',
    scopeRevision: review.scopeRevision,
    checkedAt: options.clock(),
    directorySyncedAt: options.clock(),
    rows: [
      { id: 'admin', label: 'admin', role: 'admin', siteCount: 1, groupCount: 1,
        permissions: ['member.read', 'device.read'] },
      { id: 'viewer', label: 'viewer', role: 'viewer', siteCount: 1, groupCount: 1,
        permissions: ['device.read'] },
    ],
  })
  assert.match(review.scopeRevision, /^[a-f0-9]{32}$/)

  const logout = await request(handle, incoming('POST', '/auth/logout', {
    origin, cookie, 'x-rete-session-revision': review.scopeRevision,
  }))
  assert.equal(logout.status, 204)
  await assert.rejects(orgConsole.review(session), denied)
  await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)
})

test('matching forged identity and MFA fields cannot open a console without a session cookie', async t => {
  const { options, login, subject } = await fixture(t)
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)
  const liveCookie = signedSession(await login(handle, subject, verifiedMfa))
  const liveSession = await orgConsole.open(reviewRequest(liveCookie))
  const { scopeRevision } = await orgConsole.review(liveSession)
  const fields = {
    ...options.config.members[0], organizationId: options.config.organization.id,
    source: 'oidc', mfa: true, sessionRevision: scopeRevision,
  }
  const forged = {
    ...incoming('POST', '/synthetic-organization-review?role=admin&mfa=true', {
      'x-rete-session-revision': scopeRevision,
    }),
    ...fields,
    member: fields,
    body: fields,
  }
  await assert.rejects(orgConsole.open(forged), denied)
})

test('a configured viewer cannot open a directory admin console even with signed MFA', async t => {
  const { options, login, subject } = await fixture(t, { configuredAdmin: { role: 'viewer' } })
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)
  for (const amr of [passwordOnly, verifiedMfa]) {
    const cookie = signedSession(await login(handle, subject, amr))
    await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)
  }
})

test('a signed admin with a different directory member id is denied', async t => {
  const { options, login, subject } = await fixture(t, { directoryAdmin: { id: 'different-admin' } })
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)
})

test('directory revocation and reactivation cannot revive an old console handle', async t => {
  const { options, login, subject, revokeDirectory, restoreDirectory } = await fixture(t)
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  const oldSession = await orgConsole.open(reviewRequest(cookie))
  const uncheckedSession = await orgConsole.open(reviewRequest(cookie))
  await orgConsole.review(oldSession)

  revokeDirectory()
  await assert.rejects(orgConsole.review(oldSession), denied)
  await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)
  restoreDirectory()
  await assert.rejects(orgConsole.review(oldSession), denied)
  await assert.rejects(orgConsole.review(uncheckedSession), denied)
  await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)

  const freshCookie = signedSession(await login(handle, subject, verifiedMfa))
  const freshSession = await orgConsole.open(reviewRequest(freshCookie))
  assert.equal((await orgConsole.review(freshSession)).principalId, 'admin')
})

test('matching OIDC login cannot bind a local directory account', async t => {
  const { options, login, subject } = await fixture(t, { directoryAdmin: { source: 'local' } })
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)
})

test('removing a configured site invalidates its directory scope on existing handles', async t => {
  const { options, login, subject } = await fixture(t)
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole(options)
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  const session = await orgConsole.open(reviewRequest(cookie))
  assert.equal((await orgConsole.review(session)).rows.length, 2)

  options.config.sites = options.config.sites.filter(site => site.id !== 's1')
  await assert.rejects(orgConsole.review(session), denied)
  await assert.rejects(orgConsole.open(reviewRequest(cookie)), denied)
})

test('callback binds even an unvisited login before directory revocation', async t => {
  const { options, login, subject, revokeDirectory, restoreDirectory } = await fixture(t)
  const { handle, console } = await createAuthenticatedOrganizationConsole(options)
  const old = signedSession(await login(handle, subject, verifiedMfa))
  const visited = signedSession(await login(handle, subject, verifiedMfa))
  await console.review(await console.open(reviewRequest(visited)))
  revokeDirectory()
  const inactive = signedSession(await login(handle, subject, verifiedMfa))
  restoreDirectory()
  await assert.rejects(console.open(reviewRequest(old)), denied)
  await assert.rejects(console.open(reviewRequest(inactive)), denied)
  await assert.rejects(console.open(reviewRequest(visited)), denied)
  const fresh = signedSession(await login(handle, subject, verifiedMfa))
  const session = await console.open(reviewRequest(fresh))
  assert.equal((await console.review(session)).principalId, 'admin')
  await assert.rejects(console.open(reviewRequest(old)), denied)
  await assert.rejects(console.open(reviewRequest(old + '; ' + fresh)), denied)
})

test('revocation during open cannot bind a replacement actor', async t => {
  const { options, login, subject, revokeDirectory, restoreDirectory } = await fixture(t)
  const { handle, console } = await createAuthenticatedOrganizationConsole(options)
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  const pending = console.open(reviewRequest(cookie))
  revokeDirectory()
  restoreDirectory()
  await assert.rejects(pending, denied)
})

test('an unvisited login cannot acquire extra scope under an unchanged directory revision', async t => {
  const { options, login, subject } = await fixture(t)
  const { directory } = options
  let expand = false
  const scoped = {
    list: directory.list,
    resolve(identity) {
      const actor = directory.resolve(identity)
      return expand && actor?.subject === subject ? { ...actor, sites: ['s1', 's2'] } : actor
    },
  }
  const { handle, console } = await createAuthenticatedOrganizationConsole({ ...options, directory: scoped })
  const cookie = signedSession(await login(handle, subject, verifiedMfa))
  expand = true
  await assert.rejects(console.open(reviewRequest(cookie)), denied)
})
