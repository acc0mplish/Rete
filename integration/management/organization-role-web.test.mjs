import assert from 'node:assert/strict'
import test from 'node:test'
import { incoming } from './organization/oidc-fixture.mjs'
import { withdrawalFixture } from './organization/role-withdrawal/fixture.mjs'
import { assertError, browserRequest, path, response } from './organization/role-withdrawal/web-fixture.mjs'
import { createWorkspaceRoleEndpoint, serveRole } from './organization/role-withdrawal/web.mjs'

async function workspaceCurrent(orgConsole, cookie) {
  let session
  try {
    session = await orgConsole.open(incoming('POST', path, { cookie }))
    const { scopeRevision } = await orgConsole.review(session)
    return { scopeRevision }
  } catch (error) {
    if (error?.status === 401) return null
    throw error
  } finally {
    if (session) await orgConsole.close(session)
  }
}

test('signed workspace role withdrawal is scoped to the current login and commits once', async t => {
  const fixture = await withdrawalFixture(t)
  const { organizationId, admin, viewer, outsideSite, outsideGroup, unrelated } = fixture
  const live = await fixture.openStore({ initialize: true })
  const current = cookie => workspaceCurrent(live.console, cookie)
  const endpoint = createWorkspaceRoleEndpoint({ roles: live.roles, workspaceCurrent: current })

  async function login(member, amr) {
    const { headers: { cookie } } = await live.loginAs(member, amr)
    const { scopeRevision } = await current(cookie)
    assert.match(scopeRevision, /^[0-9a-f]{32}$/)
    return { cookie, command: { organizationId, memberId: viewer.id, scopeRevision } }
  }

  const adminLogin = await login(admin)
  const viewerCookie = (await live.loginAs(viewer, ['pwd'])).headers.cookie
  const send = (action, command, cookie = adminLogin.cookie) =>
    response(serveRole, browserRequest(action, command, { headers: { cookie } }), endpoint)
  const inspect = await send('inspect', adminLogin.command)
  assert.equal(inspect.status, 200)
  const { revision, permissions } = inspect.body
  assert.match(revision, /^[0-9a-f]{64}$/)
  assert.deepEqual([...permissions].sort(), ['device.read', 'export'])
  assert.deepEqual(inspect.body, { ...adminLogin.command, revision, permissions })
  const change = { ...adminLogin.command, revision, permission: 'export' }

  const initial = live.store.read()
  async function denied(action, command, cookie, status) {
    assertError(await send(action, command, cookie), status)
    assert.deepEqual(live.store.read(), initial)
  }
  await denied('withdraw', change, '__Host-rete-session=' + 'Z'.repeat(43), 401)
  // Review is admin-only. Isolate the signed adapter's viewer denial with a matching workspace revision.
  const viewerEndpoint = createWorkspaceRoleEndpoint({
    roles: live.roles,
    workspaceCurrent: async () => ({ scopeRevision: change.scopeRevision }),
  })
  assertError(await response(serveRole, browserRequest('withdraw', change, {
    headers: { cookie: viewerCookie },
  }), viewerEndpoint), 403)
  assert.deepEqual(live.store.read(), initial)
  await denied('withdraw', { ...change, organizationId: 'other-org' }, adminLogin.cookie, 403)
  for (const member of [admin, outsideSite, outsideGroup]) {
    await denied('withdraw', { ...change, memberId: member.id }, adminLogin.cookie, 403)
  }

  const replacement = await login(admin)
  assert.notEqual(replacement.command.scopeRevision, change.scopeRevision)
  await denied('inspect', adminLogin.command, replacement.cookie, 403)
  await denied('withdraw', change, replacement.cookie, 403)
  await denied('withdraw', { ...change, scopeRevision: replacement.command.scopeRevision }, replacement.cookie, 409)
  const fresh = await send('inspect', replacement.command, replacement.cookie)
  assert.equal(fresh.status, 200)
  assert.match(fresh.body.revision, /^[0-9a-f]{64}$/)
  assert.notEqual(fresh.body.revision, revision)
  const freshChange = { ...replacement.command, revision: fresh.body.revision, permission: 'export' }
  await denied('withdraw', { ...change, revision: fresh.body.revision }, replacement.cookie, 403)
  const result = await send('withdraw', freshChange, replacement.cookie)
  assert.equal(result.status, 200)
  assert.deepEqual(result.body, { ...replacement.command, permission: 'export', generation: 1 })

  const committed = live.store.read()
  assert.equal(committed.generation, 1)
  assert.equal(committed.events.length, 1)
  assert.equal(committed.events[0].actorId, admin.id)
  assert.equal(committed.events[0].memberId, viewer.id)
  assert.equal(committed.events[0].permission, 'export')
  assertError(await send('withdraw', freshChange, replacement.cookie), [403, 409])
  assert.deepEqual(live.store.read(), committed)

  const after = await send('inspect', replacement.command, replacement.cookie)
  assert.equal(after.status, 200)
  assert.deepEqual(after.body.permissions, ['device.read'])
  assert.notEqual(after.body.revision, fresh.body.revision)
  const other = await send('inspect', { ...replacement.command, memberId: unrelated.id }, replacement.cookie)
  assert.equal(other.status, 200)
  assert.deepEqual([...other.body.permissions].sort(), ['device.read', 'export'])
})
