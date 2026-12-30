import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming, origin } from './organization/oidc-fixture.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'

const teamPath = '/synthetic/organization/teams'
const devicePath = '/synthetic/organization/devices'
const list = { action: 'list', query: '' }
const detail = id => ({ action: 'detail', id })
const exportCommand = { action: 'export' }
const loginRequired = { status: 401, body: { error: 'organization-login-required' } }
const teamForbidden = { status: 403, body: { error: 'team-forbidden' } }
const deviceForbidden = { status: 403, body: { error: 'device-forbidden' } }
const deviceNotFound = { status: 404, body: { error: 'device-not-found' } }
const roleForbidden = { status: 403, body: { error: 'role-forbidden' } }

function teams(fixture, cookie) {
  const headers = { origin, cookie }
  return {
    read: () => fixture.teamEndpoint(incoming('GET', teamPath, headers)),
    change(command) {
      const body = JSON.stringify(command)
      return fixture.teamEndpoint(incoming('POST', teamPath, {
        ...headers,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'x-rete-team-action': 'change',
      }), body)
    },
  }
}

function devices(fixture, cookie, command) {
  return fixture.deviceEndpoint(incoming('POST', devicePath, { origin, cookie }), command)
}

function teamCommand({ organizationId, principalId, scopeRevision, version }, change) {
  return { organizationId, principalId, scopeRevision, version, memberId: 'viewer', ...change }
}

async function launch(fixture, principalId, duty) {
  const { cookie, scopeRevision } = await fixture.workspaceLogin()
  const current = await fixture.workspaceDuty(cookie)
  assert.deepEqual(Object.keys(current), [
    'organizationId', 'principalId', 'scopeRevision', 'duty', 'directorySyncedAt',
  ])
  assert.deepEqual(current, {
    organizationId: 'synthetic-org',
    principalId,
    scopeRevision,
    duty,
    directorySyncedAt: current.directorySyncedAt,
  })
  assert.equal(Object.isFrozen(current), true)
  assert.equal(Number.isSafeInteger(current.directorySyncedAt), true)
  assert.deepEqual(await fixture.workspaceCurrent(cookie), { scopeRevision })
  return { cookie, scopeRevision }
}

async function endSession(fixture, { cookie, scopeRevision }, duty, denied) {
  assert.equal(await fixture.workspaceLogout(cookie, scopeRevision), true)
  assert.equal(await fixture.workspaceDuty(cookie), null)
  assert.equal(await fixture.workspaceCurrent(cookie), null)
  assert.deepEqual(await denied(cookie), loginRequired)
  const next = await fixture.workspaceLogin()
  assert.equal((await fixture.workspaceDuty(next.cookie)).duty, duty)
  fixture.revokeDirectory()
  assert.equal(await fixture.workspaceDuty(next.cookie), null)
  assert.equal(await fixture.workspaceCurrent(next.cookie), null)
  assert.deepEqual(await denied(next.cookie), loginRequired)
  assert.equal(await fixture.workspaceLogout(next.cookie, next.scopeRevision), false)
}

test('invalid launch duty fails before any network login', async t => {
  const fetch = t.mock.method(globalThis, 'fetch', () => assert.fail('Unexpected network request'))
  for (const duty of ['owner', 'Admin', null]) {
    await assert.rejects(createWorkspaceFixture(t, { duty }), error =>
      error instanceof TypeError && error.message === 'Invalid synthetic workspace duty')
  }
  assert.equal(fetch.mock.callCount(), 0)
})

test('default launch keeps the signed administrator duty and both panels', async t => {
  const fixture = await createWorkspaceFixture(t)
  const session = await launch(fixture, 'admin', 'admin')
  const legacy = await fixture.cookie()
  const legacyDuty = await fixture.workspaceDuty(legacy)
  assert.equal(legacyDuty.principalId, 'admin')
  assert.equal(legacyDuty.duty, 'admin')
  assert.deepEqual(await fixture.workspaceCurrent(legacy), { scopeRevision: legacyDuty.scopeRevision })
  const viewer = await fixture.viewerCookie()
  assert.equal(await fixture.workspaceDuty(viewer), null)
  assert.equal(await fixture.workspaceCurrent(viewer), null)

  const adminTeams = teams(fixture, session.cookie)
  const initial = await adminTeams.read()
  assert.equal(initial.status, 200)
  assert.equal(initial.body.principalId, 'admin')
  assert.deepEqual(initial.body.rows.map(row => row.id), ['viewer'])
  const listed = await devices(fixture, session.cookie, list)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.principalId, 'admin')
  assert.equal(listed.body.scopeRevision, session.scopeRevision)
  assert.equal(listed.body.canExport, true)
  assert.deepEqual(listed.body.rows.map(row => row.id), ['alpha', 'beta'])
  const exported = await devices(fixture, session.cookie, exportCommand)
  assert.equal(exported.status, 200)
  assert.deepEqual(exported.body.rows.map(row => row.id), ['alpha', 'beta'])
  await endSession(fixture, session, 'admin', cookie => teams(fixture, cookie).read())
})

test('roster duty reads and edits in-scope members while direct device access is denied', async t => {
  const fixture = await createWorkspaceFixture(t, { duty: 'roster' })
  const session = await launch(fixture, 'roster-admin', 'roster')
  const roster = teams(fixture, session.cookie)
  const initial = await roster.read()
  assert.equal(initial.status, 200)
  assert.equal(initial.body.organizationId, 'synthetic-org')
  assert.equal(initial.body.principalId, 'roster-admin')
  assert.equal(initial.body.scopeRevision, session.scopeRevision)
  assert.equal(initial.body.canAssign, true)
  assert.equal(initial.body.canEdit, true)
  assert.deepEqual(initial.body.teams.map(team => team.id), ['inside', 'second'])
  assert.deepEqual(initial.body.rows.map(row => row.id), ['viewer'])
  assert.deepEqual(initial.body.rows[0].eligibleTeamIds, ['inside', 'second'])

  assert.deepEqual(
    await roster.change(teamCommand(initial.body, { action: 'assign', teamId: 'outside' })),
    teamForbidden,
  )
  assert.deepEqual(
    await roster.change(teamCommand(initial.body, { action: 'assign', teamId: 'inside', memberId: 'hidden' })),
    teamForbidden,
  )
  assert.deepEqual((await roster.read()).body.rows, initial.body.rows)
  const assigned = await roster.change(teamCommand(initial.body, { action: 'assign', teamId: 'inside' }))
  assert.equal(assigned.status, 200)
  assert.equal(assigned.body.rows[0].teamId, 'inside')
  const edited = await roster.change(teamCommand(assigned.body, { action: 'edit', alias: '지원 담당' }))
  assert.equal(edited.status, 200)
  assert.equal(edited.body.rows[0].alias, '지원 담당')
  assert.deepEqual((await roster.read()).body.rows, edited.body.rows)
  for (const command of [list, detail('alpha'), exportCommand]) {
    assert.deepEqual(await devices(fixture, session.cookie, command), deviceForbidden)
  }
  await endSession(fixture, session, 'roster', cookie => teams(fixture, cookie).read())
})

test('devices duty reads scoped devices only and rejects admin-only panels', async t => {
  const fixture = await createWorkspaceFixture(t, { duty: 'devices' })
  const session = await launch(fixture, 'device-reader', 'devices')
  const listed = await devices(fixture, session.cookie, list)
  assert.equal(listed.status, 200)
  assert.equal(listed.body.organizationId, 'synthetic-org')
  assert.equal(listed.body.principalId, 'device-reader')
  assert.equal(listed.body.scopeRevision, session.scopeRevision)
  assert.equal(listed.body.canExport, false)
  assert.deepEqual(listed.body.rows.map(row => row.id), ['alpha', 'beta'])
  const alpha = await devices(fixture, session.cookie, detail('alpha'))
  assert.equal(alpha.status, 200)
  assert.deepEqual(alpha.body.rows.map(row => row.id), ['alpha'])
  assert.equal(alpha.body.principalId, 'device-reader')
  for (const id of ['outside', 'unassigned-group']) {
    assert.deepEqual(await devices(fixture, session.cookie, detail(id)), deviceNotFound)
  }
  assert.deepEqual(
    (await devices(fixture, session.cookie, { action: 'list', query: 'Outside' })).body.rows,
    [],
  )
  assert.deepEqual(await devices(fixture, session.cookie, exportCommand), deviceForbidden)
  assert.deepEqual(await teams(fixture, session.cookie).read(), teamForbidden)
  assert.deepEqual(
    await fixture.roleEndpoint(session.cookie, 'inspect', {
      organizationId: 'synthetic-org', memberId: 'viewer', scopeRevision: session.scopeRevision,
    }),
    roleForbidden,
  )
  assert.throws(
    () => fixture.reportEndpoint({
      headers: { cookie: session.cookie }, socket: { encrypted: true },
    }, 'inspect', {
      organizationId: 'synthetic-org', deviceId: 'alpha', scopeRevision: session.scopeRevision,
    }),
    error => error?.status === 403 && error?.code === 'report-control-denied',
  )
  await endSession(fixture, session, 'devices', cookie => devices(fixture, cookie, list))
})
