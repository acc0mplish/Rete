import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, incoming } from '../oidc-fixture.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'
import { openStoredDirectory } from './index.mjs'
import { createDirectoryRefresh } from './refresh.mjs'

test('refresh revokes an existing signed login and reactivation requires a fresh login', async t => {
  const { options, login, subject } = await signedIssuer(t)
  const { config } = options
  const organizationId = config.organization.id
  const { issuer } = config.oidc
  let now = options.clock()
  const clock = () => now
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const accounts = config.members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc', groups: ['group-1'],
    permissions: member.role === 'admin' ? ['member.read', 'device.read'] : ['device.read'],
  }))
  const directory = openStoredDirectory(db, { organizationId, accounts, clock }, { initialize: true })
  let adminActive = true
  const refresh = createDirectoryRefresh({
    directory, organizationId, clock,
    providers: [{
      issuer, source: 'oidc',
      read: async () => ({
        issuer, organizationId, at: clock(),
        records: accounts.map(account => ({
          subject: account.subject, active: account.subject !== subject || adminActive,
        })),
      }),
    }],
  })
  t.after(() => refresh.close())
  assert.deepEqual(await refresh.tick(), ['applied'])
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole({
    ...options, directory, clock,
  })
  async function issueLogin() {
    const result = await login(handle, subject, ['pwd', 'mfa'])
    assert.equal(result.tokenIssued, true)
    assert.equal(result.status, 302)
    assert.equal(result.headers.location, '/')
    return cookiePair(result.headers['set-cookie'], '__Host-rete-session')
  }
  const request = cookie => incoming('GET', '/synthetic-organization-review', { cookie })
  const denied = error => [401, 403].includes(error?.status)
  const oldCookie = await issueLogin()
  const session = await orgConsole.open(request(oldCookie))
  assert.equal((await orgConsole.review(session)).principalId, 'admin')

  now += 60_000
  adminActive = false
  assert.deepEqual(await refresh.tick(), ['applied'])
  await assert.rejects(orgConsole.review(session), denied)
  await assert.rejects(orgConsole.open(request(oldCookie)), denied)

  now += 60_000
  adminActive = true
  assert.deepEqual(await refresh.tick(), ['applied'])
  await assert.rejects(orgConsole.review(session), denied)
  await assert.rejects(orgConsole.open(request(oldCookie)), denied)
  const freshSession = await orgConsole.open(request(await issueLogin()))
  assert.equal((await orgConsole.review(freshSession)).principalId, 'admin')
})
