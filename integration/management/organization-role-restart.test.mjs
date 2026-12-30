import assert from 'node:assert/strict'
import { test } from 'node:test'
import { cookiePair } from './organization/oidc-fixture.mjs'
import { assertError, browserRequest, response } from './organization/role-withdrawal/web-fixture.mjs'
import { serveRole } from './organization/role-withdrawal/web.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'
import { createWorkspaceSession } from './organization/workspace/session-http.mjs'
import {
  assertDenied, assertSession, launchPair, revisionHeader, sessionRequest, sessionResponse, workspaceOrigin,
} from './organization/workspace/session-test-kit.mjs'

test('signed workspace role commands expire at logout and require reinspection after login', async t => {
  const fixture = await createWorkspaceFixture(t)
  assert.equal(typeof fixture.roleEndpoint, 'function', 'Missing workspace role endpoint')
  const session = createWorkspaceSession(fixture, workspaceOrigin)
  const launch = launchPair(session)
  const sendSession = (action, cookie, revision) => sessionResponse(session, sessionRequest(
    action, cookie ? launch + '; ' + cookie : launch, { headers: { [revisionHeader]: revision } },
  ))
  const sendRole = (action, command, cookie) => response(
    (req, res, _origin, endpoint) => serveRole(req, res, workspaceOrigin, endpoint),
    browserRequest(action, command, {
      headers: { host: new URL(workspaceOrigin).host, origin: workspaceOrigin, referer: workspaceOrigin + '/', cookie },
    }),
    fixture.roleEndpoint,
  )

  const initialPermissions = ['device.read', 'export']
  async function inspect(command, cookie, expectedPermissions) {
    const result = await sendRole('inspect', command, cookie)
    assert.equal(result.status, 200)
    const { revision, permissions } = result.body
    assert.match(revision, /^[0-9a-f]{64}$/)
    assert.deepEqual([...permissions].sort(), expectedPermissions)
    assert.deepEqual(result.body, { ...command, revision, permissions })
    return revision
  }

  async function login(previousCookie) {
    const result = await sendSession('login', previousCookie)
    const scopeRevision = assertSession(result)
    const cookie = cookiePair(result.headers['set-cookie'], '__Host-rete-session')
    assertSession(await sendSession('current', cookie), scopeRevision)
    return { cookie, command: { organizationId: 'synthetic-org', memberId: 'viewer', scopeRevision } }
  }

  assertDenied(await sessionResponse(session, sessionRequest('login')), [403])
  assertDenied(await sendSession('current'), [401])
  const first = await login()
  assertDenied(await sessionResponse(session, sessionRequest('current', first.cookie)), [403])
  const revision = await inspect(first.command, first.cookie, initialPermissions)
  const withdrawal = { ...first.command, revision, permission: 'export' }

  const viewerCookie = await fixture.viewerCookie()
  assertDenied(await sendSession('current', viewerCookie), [401])
  assertError(await sendRole('inspect', first.command, viewerCookie), 401)
  for (const mismatch of [{ memberId: 'admin' }, { organizationId: 'other-org' }, { memberId: 'hidden' }]) {
    assertError(await sendRole('withdraw', { ...withdrawal, ...mismatch }, first.cookie), 403)
  }
  assertError(await sendRole('withdraw', { ...withdrawal, revision: 'invalid' }, first.cookie), 400)
  assert.equal(await inspect(first.command, first.cookie, initialPermissions), revision)

  const { scopeRevision } = first.command
  const logout = await sendSession('logout', first.cookie, scopeRevision)
  assert.equal(logout.status, 204)
  assert.equal(logout.body, '')
  assertDenied(await sendSession('current', first.cookie), [401], [scopeRevision])
  assertError(await sendRole('inspect', first.command, first.cookie), 401)
  assertError(await sendRole('withdraw', withdrawal, first.cookie), 401)

  const second = await login(first.cookie)
  assert.notEqual(second.cookie, first.cookie)
  assert.notEqual(second.command.scopeRevision, scopeRevision)
  assertDenied(await sendSession('logout', first.cookie, scopeRevision), [401, 409], [scopeRevision])
  assertDenied(await sendSession('logout', second.cookie, scopeRevision), [409], [scopeRevision])
  assertSession(await sendSession('current', second.cookie), second.command.scopeRevision)
  assertError(await sendRole('inspect', second.command, first.cookie), 401)
  assertError(await sendRole('inspect', first.command, second.cookie), 403)
  assertError(await sendRole('withdraw', withdrawal, second.cookie), 403)
  assertError(await sendRole('withdraw', {
    ...second.command, revision, permission: withdrawal.permission,
  }, second.cookie), 409)

  const freshRevision = await inspect(second.command, second.cookie, initialPermissions)
  assert.notEqual(freshRevision, revision)
  const fresh = { ...second.command, revision: freshRevision, permission: withdrawal.permission }
  const result = await sendRole('withdraw', fresh, second.cookie)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ...second.command, permission: fresh.permission, generation: 1 })
  assertError(await sendRole('withdraw', fresh, second.cookie), [403, 409])

  const remaining = ['device.read']
  const finalRevision = await inspect(second.command, second.cookie, remaining)
  assert.notEqual(finalRevision, freshRevision)
  assertError(await sendRole('withdraw', { ...fresh, revision: finalRevision }, second.cookie), 403)
  assert.equal(await inspect(second.command, second.cookie, remaining), finalRevision)
})
