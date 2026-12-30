import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming, origin, cookiePair } from './organization/oidc-fixture.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'
import { createWorkspaceSession } from './organization/workspace/session-http.mjs'
import {
  assertDenied, assertSession, launchPair, revisionHeader, revisionPattern,
  sessionAttributes, sessionRequest, sessionResponse, workspaceOrigin,
} from './organization/workspace/session-test-kit.mjs'

const teamPath = '/synthetic/organization/teams'
const devicePath = '/synthetic/organization/devices'
const list = { action: 'list', query: '' }
const loginRequired = { status: 401, body: { error: 'organization-login-required' } }

async function readPanels(fixture, cookie, scopeRevision) {
  const headers = { origin, cookie }
  const team = await fixture.teamEndpoint(incoming('GET', teamPath, headers))
  const devices = await fixture.deviceEndpoint(incoming('POST', devicePath, headers), list)
  for (const result of [team, devices]) {
    assert.equal(result.status, 200)
    assert.equal(result.body.organizationId, 'synthetic-org')
    assert.equal(result.body.principalId, 'admin')
    assert.equal(result.body.scopeRevision, scopeRevision)
  }
  assert.deepEqual(team.body.teams.map(row => row.id), ['inside', 'second'])
  assert.deepEqual(devices.body.rows.map(row => row.id), ['alpha', 'beta'])
  return team.body
}

function editTeam(fixture, cookie, { organizationId, principalId, scopeRevision, version }) {
  const body = JSON.stringify({
    organizationId, principalId, scopeRevision, version,
    action: 'edit', memberId: 'viewer', alias: 'Stale mutation',
  })
  return fixture.teamEndpoint(incoming('POST', teamPath, {
    origin, cookie, 'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(body)), 'x-rete-team-action': 'change',
  }), body)
}

test('signed workspace fixture accepts only fresh synthetic administrator sessions', async t => {
  const fixture = await createWorkspaceFixture(t)
  const { cookie, scopeRevision } = await fixture.workspaceLogin()
  assert.match(cookie, /^__Host-rete-session=[A-Za-z0-9_-]{43}$/)
  assert.match(scopeRevision, revisionPattern)
  assert.deepEqual(await fixture.workspaceCurrent(cookie), { scopeRevision })
  const viewer = await fixture.viewerCookie()
  assert.equal(await fixture.workspaceCurrent(viewer), null)
  assert.equal(await fixture.workspaceLogout(viewer, scopeRevision), false)
  assert.equal(await fixture.workspaceCurrent(undefined), null)
  assert.equal(await fixture.workspaceCurrent('__Host-rete-session=invalid'), null)
  assert.equal(await fixture.workspaceLogout(cookie, 'not-a-revision'), false)
  assert.deepEqual(await fixture.workspaceCurrent(cookie), { scopeRevision })

  const expiredAt = Date.now() + 24 * 60 * 60 * 1000
  const clock = t.mock.method(Date, 'now', () => expiredAt)
  try {
    assert.equal(await fixture.workspaceCurrent(cookie), null)
    assert.equal(await fixture.workspaceLogout(cookie, scopeRevision), false)
  } finally {
    clock.mock.restore()
  }
})

test('manual HTTP login restores signed scope and logout revokes the underlying session', async t => {
  const fixture = await createWorkspaceFixture(t)
  const session = createWorkspaceSession(fixture, workspaceOrigin)
  const launch = launchPair(session)
  const send = (action, cookie, revision) => sessionResponse(session, sessionRequest(
    action, cookie ? launch + '; ' + cookie : launch, { headers: { [revisionHeader]: revision } },
  ))
  assertDenied(await send('current'), [401])
  const login = await send('login')
  const firstRevision = assertSession(login)
  const firstCookie = cookiePair(login.headers['set-cookie'], '__Host-rete-session')
  assert.deepEqual([login.headers['set-cookie']].flat(), [firstCookie + sessionAttributes])

  const restored = await send('current', firstCookie)
  assertSession(restored, firstRevision)
  assert.equal(restored.headers['set-cookie'], undefined)
  const firstTeam = await readPanels(fixture, firstCookie, firstRevision)

  const logouts = await Promise.all([
    send('logout', firstCookie, firstRevision),
    send('logout', firstCookie, firstRevision),
  ])
  const successfulLogouts = logouts.filter(response => response.status === 204)
  assert.equal(successfulLogouts.length, 1)
  const [logout] = successfulLogouts
  assertDenied(logouts.find(response => response !== logout), [401, 409], [firstRevision])
  assert.equal(logout.body, '')
  assert.equal(logout.headers['set-cookie'], undefined)
  assert.equal(await fixture.workspaceCurrent(firstCookie), null)
  assertDenied(await send('current', firstCookie), [401], [firstRevision])
  assert.deepEqual(await fixture.teamEndpoint(incoming('GET', teamPath, { origin, cookie: firstCookie })), loginRequired)
  assert.deepEqual(await fixture.deviceEndpoint(incoming('POST', devicePath, { origin, cookie: firstCookie }), list), loginRequired)
  assert.deepEqual(await editTeam(fixture, firstCookie, firstTeam), loginRequired)

  const replacement = await send('login', firstCookie)
  const secondRevision = assertSession(replacement)
  const secondCookie = cookiePair(replacement.headers['set-cookie'], '__Host-rete-session')
  assert.notEqual(secondCookie, firstCookie)
  assert.notEqual(secondRevision, firstRevision)
  assertDenied(await send('logout', secondCookie, firstRevision), [409], [firstRevision, secondRevision])
  assertDenied(await send('logout', firstCookie, firstRevision), [401, 409], [firstRevision])
  assertSession(await send('current', secondCookie), secondRevision)
  const secondTeam = await readPanels(fixture, secondCookie, secondRevision)
  assert.deepEqual(await editTeam(fixture, secondCookie, firstTeam), {
    status: 409, body: { error: 'team-roster-stale' },
  })
  const afterStaleEdit = await readPanels(fixture, secondCookie, secondRevision)
  assert.deepEqual(afterStaleEdit.rows, secondTeam.rows)

  const viewer = await fixture.viewerCookie()
  assertDenied(await send('current', viewer), [401], [secondRevision])
  assertDenied(await send('logout', viewer, secondRevision), [401, 409], [secondRevision])
  fixture.revokeDirectory()
  assertDenied(await send('current', secondCookie), [401], [secondRevision])
  assert.equal(await fixture.workspaceCurrent(secondCookie), null)
  assert.deepEqual(await editTeam(fixture, secondCookie, secondTeam), loginRequired)
})
