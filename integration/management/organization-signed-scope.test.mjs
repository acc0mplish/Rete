import assert from 'node:assert/strict'
import test from 'node:test'
import { setup as setupJobs } from './organization/job-session/fixture.mjs'
import { incoming, origin } from './organization/oidc-fixture.mjs'
import { withdrawalFixture } from './organization/role-withdrawal/fixture.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'
import { createWorkspaceSession } from './organization/workspace/session-http.mjs'
import {
  assertSession, launchPair, sessionRequest, sessionResponse, workspaceOrigin,
} from './organization/workspace/session-test-kit.mjs'

const foreignOrganization = 'other-org'
const roleDenied = { status: 403, code: 'organization-role-denied' }
const jobDenied = status => ({ status, code: 'organization_job_denied' })

test('launched workspace rejects foreign requests before a scoped export and withdrawal', async t => {
  const fixture = await createWorkspaceFixture(t)
  const session = createWorkspaceSession(fixture, workspaceOrigin)
  const login = await sessionResponse(session, sessionRequest('login', launchPair(session)))
  const scopeRevision = assertSession(login)
  const [cookie] = login.headers['set-cookie'].split(';')
  const organizationId = 'synthetic-org'
  const deviceRequest = incoming('POST', '/synthetic/organization/devices', { origin, cookie })
  const exportCommand = { action: 'export' }
  assert.deepEqual(await fixture.deviceEndpoint(deviceRequest, {
    ...exportCommand, organizationId: foreignOrganization,
  }), { status: 400, body: { error: 'invalid-device-command' } })

  const readExport = async () => {
    const { status, body } = await fixture.deviceEndpoint(deviceRequest, exportCommand)
    assert.equal(status, 200)
    assert.equal(body.organizationId, organizationId)
    assert.equal(body.principalId, 'admin')
    assert.equal(body.scopeRevision, scopeRevision)
    assert.equal(body.canExport, true)
    assert.deepEqual(body.rows.map(({ id, siteId, groupId }) => [id, siteId, groupId]), [
      ['alpha', 's1', 'group-1'], ['beta', 's1', 'group-1'],
    ])
    return body.rows
  }
  const exported = await readExport()
  const selection = { organizationId, memberId: 'viewer', scopeRevision }
  const inspect = await fixture.roleEndpoint(cookie, 'inspect', selection)
  assert.equal(inspect.status, 200)
  assert.deepEqual(inspect.body.permissions, ['device.read', 'export'])
  const change = { ...selection, revision: inspect.body.revision, permission: 'export' }
  for (const override of [{ organizationId: foreignOrganization }, { memberId: 'hidden' }]) {
    assert.deepEqual(await fixture.roleEndpoint(cookie, 'withdraw', { ...change, ...override }),
      { status: 403, body: { error: 'role-forbidden' } })
  }
  assert.deepEqual(await fixture.roleEndpoint(cookie, 'inspect', selection), inspect)
  assert.deepEqual(await fixture.roleEndpoint(cookie, 'withdraw', change), {
    status: 200, body: { ...selection, permission: 'export', generation: 1 },
  })
  const remaining = await fixture.roleEndpoint(cookie, 'inspect', selection)
  assert.equal(remaining.status, 200)
  assert.deepEqual(remaining.body.permissions, ['device.read'])
  assert.deepEqual(await readExport(), exported)
})

test('denied withdrawal leaves signed export authority intact until the in-scope withdrawal commits', async t => {
  const { organizationId, admin, viewer, outsideSite, outsideGroup, unrelated, openStore } =
    await withdrawalFixture(t)
  const { roles, console: orgConsole, store, loginAs } = await openStore({ initialize: true })
  const adminRequest = await loginAs(admin)
  const viewerRequest = await loginAs(viewer)
  const viewerSession = await orgConsole.open(viewerRequest)
  const control = await orgConsole.open(await loginAs(unrelated))
  const selection = { organizationId, memberId: viewer.id }
  const before = roles.inspect(adminRequest, selection)
  const change = { ...selection, revision: before.revision, permission: 'export' }

  for (const override of [
    { organizationId: foreignOrganization }, { memberId: outsideSite.id }, { memberId: outsideGroup.id },
  ]) {
    assert.throws(() => roles.withdraw(adminRequest, { ...change, ...override }), roleDenied)
  }
  assert.deepEqual(store.read(), { generation: 0, events: [] })
  assert.deepEqual(roles.inspect(adminRequest, selection), before)
  assert.deepEqual(await orgConsole.exportRows(viewerSession), [])
  assert.deepEqual(roles.withdraw(adminRequest, change), {
    generation: 1, memberId: viewer.id, permission: 'export',
  })
  await assert.rejects(orgConsole.exportRows(viewerSession), { status: 401 })
  const replacement = await orgConsole.open(await loginAs(viewer))
  await assert.rejects(orgConsole.exportRows(replacement),
    { status: 403, code: 'organization-permission-required' })
  assert.deepEqual(await orgConsole.list(replacement), [])
  assert.deepEqual(await orgConsole.exportRows(control), [])
  assert.deepEqual(roles.inspect(adminRequest, selection).permissions,
    before.permissions.filter(permission => permission !== 'export'))
  const { generation, events } = store.read()
  assert.equal(generation, 1)
  assert.deepEqual(events.map(({ actorId, memberId, permission }) => [actorId, memberId, permission]),
    [[admin.id, viewer.id, 'export']])
})

test('signed export jobs reject foreign and excluded targets and recheck a move at approval', async t => {
  const audit = []
  const { jobs, signedRequest, command, move, snapshot } = await setupJobs(t, event => {
    audit.push(event)
    return true
  })
  const admin = await signedRequest('admin')
  const reviewer = await signedRequest('reviewer')
  const input = command('export')
  const initial = snapshot()
  assert.throws(() => jobs.schedule(admin, { ...input, organizationId: foreignOrganization }), jobDenied(400))
  assert.throws(() => jobs.schedule(admin, { ...input, deviceId: 'excluded-device' }), jobDenied(503))
  assert.deepEqual(audit, [])
  assert.deepEqual(snapshot(), initial)

  const stale = jobs.schedule(admin, input)
  move()
  const moved = snapshot()
  const previousTarget = initial.rows.find(row => row.id === input.deviceId)
  const currentTarget = moved.rows.find(row => row.id === input.deviceId)
  assert.equal(previousTarget.siteId, 's1')
  assert.equal(currentTarget.siteId, 's2')
  assert.notEqual(currentTarget.groupId, previousTarget.groupId)
  assert.deepEqual(moved.accounts, initial.accounts)
  assert.throws(() => jobs.approve(stale, reviewer), jobDenied(409))
  assert.throws(() => jobs.run(stale), jobDenied(409))
  assert.deepEqual(audit, [])
  assert.deepEqual(snapshot(), moved)

  const current = jobs.schedule(admin, command('export'))
  jobs.approve(current, reviewer)
  assert.deepEqual(jobs.run(current), { status: 'reviewed' })
  assert.equal(audit.length, 1)
  assert.deepEqual(audit[0].target, { ...currentTarget, organizationId: input.organizationId })
  assert.equal(audit[0].action, 'export')
  assert.deepEqual(snapshot(), moved)
})

test('withdrawing reviewer directory authority blocks approval of a pending signed job', async t => {
  const audit = []
  const { jobs, signedRequest, command, revoke, snapshot } = await setupJobs(t, event => {
    audit.push(event)
    return true
  })
  const admin = await signedRequest('admin')
  const reviewer = await signedRequest('reviewer')
  const control = jobs.schedule(admin, command())
  const pending = jobs.schedule(admin, command())
  jobs.approve(control, reviewer)
  assert.deepEqual(jobs.run(control), { status: 'reviewed' })
  assert.equal(audit.length, 1)
  const successfulAudit = structuredClone(audit)

  revoke('reviewer')
  const withdrawn = snapshot()
  assert.throws(() => jobs.approve(pending, reviewer), jobDenied(401))
  assert.throws(() => jobs.run(pending), jobDenied(409))
  assert.deepEqual(audit, successfulAudit)
  assert.deepEqual(snapshot(), withdrawn)
})
