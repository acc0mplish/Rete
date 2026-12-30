import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming, origin } from './organization/oidc-fixture.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'

const teamPath = '/synthetic/organization/teams'
const devicePath = '/synthetic/organization/devices'
const list = { action: 'list', query: '' }
const loginRequired = { status: 401, body: { error: 'organization-login-required' } }
const teamForbidden = { status: 403, body: { error: 'team-forbidden' } }
const deviceForbidden = { status: 403, body: { error: 'device-forbidden' } }
const deviceNotFound = { status: 404, body: { error: 'device-not-found' } }
const stale = { status: 409, body: { error: 'team-roster-stale' } }

function requests(fixture, cookie) {
  const headers = cookie === undefined ? { origin } : { origin, cookie }
  return {
    readTeams: () => fixture.teamEndpoint(incoming('GET', teamPath, headers)),
    changeTeam(command) {
      const body = JSON.stringify(command)
      return fixture.teamEndpoint(incoming('POST', teamPath, {
        ...headers,
        'content-type': 'application/json',
        'content-length': String(Buffer.byteLength(body)),
        'x-rete-team-action': 'change',
      }), body)
    },
    devices: command => fixture.deviceEndpoint(incoming('POST', devicePath, headers), command),
  }
}

function success(result) {
  assert.equal(result.status, 200)
  return result.body
}

function binding({ organizationId, principalId, scopeRevision }) {
  return { organizationId, principalId, scopeRevision }
}

function command(snapshot, change) {
  return { ...binding(snapshot), version: snapshot.version, memberId: 'viewer', ...change }
}

test('one signed MFA session scopes both panels and enforces the viewer role', async t => {
  const fixture = await createWorkspaceFixture(t)
  const admin = requests(fixture, await fixture.cookie())
  const team = success(await admin.readTeams())
  const devices = success(await admin.devices(list))
  assert.equal(team.organizationId, 'synthetic-org')
  assert.equal(team.principalId, 'admin')
  assert.deepEqual(binding(devices), binding(team))
  assert.equal(team.canAssign, true)
  assert.equal(team.canEdit, true)
  assert.equal(devices.canExport, true)
  assert.deepEqual(team.teams, [
    { id: 'inside', label: '운영팀' },
    { id: 'second', label: '기술지원팀' },
  ])
  assert.deepEqual(team.rows.map(row => row.id), ['viewer'])
  assert.equal(team.rows[0].label, '현장 지원 담당자')
  assert.deepEqual(team.rows[0].eligibleTeamIds, ['inside', 'second'])
  const minimalRows = [
    { id: 'alpha', name: '서울 업무 PC', siteId: 's1', groupId: 'group-1' },
    { id: 'beta', name: '서울 지원 PC', siteId: 's1', groupId: 'group-1' },
  ]
  assert.deepEqual(devices.rows, [
    { ...minimalRows[0], report: fixture.alphaReport },
    { ...minimalRows[1], report: { state: 'never-reported', os: null, version: null, lastReportAt: null } },
  ])
  assert.deepEqual(success(await admin.devices({ action: 'export' })).rows, minimalRows)
  assert.deepEqual(success(await admin.devices({ action: 'list', query: '지원' })).rows, [devices.rows[1]])
  assert.deepEqual(success(await admin.devices({ action: 'detail', id: 'alpha' })).rows, [devices.rows[0]])
  assert.deepEqual(success(await admin.devices({ action: 'list', query: 'missing' })).rows, [])
  for (const id of ['missing', 'outside', 'unassigned-group']) {
    assert.deepEqual(await admin.devices({ action: 'detail', id }), deviceNotFound)
  }

  const viewer = requests(fixture, await fixture.viewerCookie())
  assert.deepEqual(await viewer.readTeams(), teamForbidden)
  assert.deepEqual(await viewer.changeTeam(command(team, { action: 'assign', teamId: 'inside' })), teamForbidden)
  assert.deepEqual(await viewer.devices(list), deviceForbidden)
  assert.deepEqual(await viewer.devices({ action: 'export' }), deviceForbidden)
})

test('team assignments and aliases roundtrip within scope and survive a new signed login', async t => {
  const fixture = await createWorkspaceFixture(t)
  const admin = requests(fixture, await fixture.cookie())
  const initial = success(await admin.readTeams())
  assert.equal(initial.rows[0].teamId, null)
  assert.equal(initial.rows[0].alias, null)
  for (const teamId of ['outside', 'other-group']) {
    assert.deepEqual(await admin.changeTeam(command(initial, { action: 'assign', teamId })), teamForbidden)
  }
  assert.deepEqual(await admin.changeTeam(command(initial, {
    action: 'assign', teamId: 'inside', memberId: 'hidden',
  })), teamForbidden)
  const assignment = command(initial, { action: 'assign', teamId: 'inside' })
  const assigned = success(await admin.changeTeam(assignment))
  assert.equal(assigned.rows[0].teamId, 'inside')
  assert.deepEqual(await admin.changeTeam(assignment), stale)
  const edited = success(await admin.changeTeam(command(assigned, { action: 'edit', alias: '지원 담당' })))
  assert.equal(edited.rows[0].alias, '지원 담당')
  const move = command(edited, { action: 'assign', teamId: 'second' })
  const moved = success(await admin.changeTeam(move))
  assert.deepEqual(moved.rows, [{ ...edited.rows[0], teamId: 'second' }])
  assert.deepEqual(success(await admin.readTeams()).rows, moved.rows)

  const replacement = requests(fixture, await fixture.cookie())
  assert.deepEqual(await replacement.changeTeam(command(moved, { action: 'edit', alias: 'Old session' })), stale)
  const current = success(await replacement.readTeams())
  assert.notEqual(current.scopeRevision, moved.scopeRevision)
  assert.deepEqual(current.rows, moved.rows)
  assert.deepEqual(binding(success(await replacement.devices(list))), binding(current))
  for (const mismatch of [{ organizationId: 'other-org' }, { principalId: 'viewer' }]) {
    assert.deepEqual(await replacement.changeTeam({
      ...command(current, { action: 'edit', alias: 'Wrong binding' }), ...mismatch,
    }), teamForbidden)
  }
  assert.deepEqual(success(await replacement.readTeams()).rows, moved.rows)
})

test('missing authentication and directory revocation deny both panels', async t => {
  const fixture = await createWorkspaceFixture(t)
  const unauthenticated = requests(fixture)
  assert.deepEqual(await unauthenticated.readTeams(), loginRequired)
  assert.deepEqual(await unauthenticated.devices(list), loginRequired)

  const signedCookie = await fixture.cookie()
  const admin = requests(fixture, signedCookie)
  const team = success(await admin.readTeams())
  success(await admin.devices(list))

  const insecureDevice = incoming('POST', devicePath, { cookie: signedCookie })
  insecureDevice.socket.encrypted = false
  assert.deepEqual(await fixture.deviceEndpoint(insecureDevice, list), loginRequired)
  const wrongOrigin = incoming('GET', teamPath, { origin: 'https://wrong.invalid', cookie: signedCookie })
  assert.deepEqual(await fixture.teamEndpoint(wrongOrigin), teamForbidden)

  fixture.revokeDirectory()
  assert.deepEqual(await admin.readTeams(), loginRequired)
  assert.deepEqual(await admin.changeTeam(command(team, { action: 'edit', alias: 'Revoked session' })), loginRequired)
  assert.deepEqual(await admin.devices(list), loginRequired)
  assert.deepEqual(await admin.devices({ action: 'detail', id: 'alpha' }), loginRequired)
  assert.deepEqual(await admin.devices({ action: 'export' }), loginRequired)
})

test('an expired signed login denies both panels and rejects a queued team mutation', async t => {
  const fixture = await createWorkspaceFixture(t)
  const admin = requests(fixture, await fixture.cookie())
  const team = success(await admin.readTeams())
  success(await admin.devices(list))
  const expiredAt = Date.now() + 24 * 60 * 60 * 1000
  const clock = t.mock.method(Date, 'now', () => expiredAt)
  try {
    assert.deepEqual(await admin.readTeams(), loginRequired)
    assert.deepEqual(await admin.changeTeam(command(team, { action: 'assign', teamId: 'inside' })), loginRequired)
    assert.deepEqual(await admin.devices(list), loginRequired)
  } finally {
    clock.mock.restore()
  }
})
