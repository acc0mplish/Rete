import assert from 'node:assert/strict'
import test from 'node:test'
import { incoming } from './organization/oidc-fixture.mjs'
import { withdrawalFixture } from './organization/role-withdrawal/fixture.mjs'

const roleDenied = { code: 'organization-role-denied' }
const sessionDenied = error => error?.status === 401
const permissionDenied = { status: 403, code: 'organization-permission-required' }

async function assertRetainedAccess(orgConsole, session) {
  assert.deepEqual(await orgConsole.list(session), [])
  assert.deepEqual(await orgConsole.exportRows(session), [])
}

test('signed MFA withdrawal survives viewer relogin, withdrawal store restart and directory sync', async t => {
  const {
    organizationId, directory, admin, viewer, outsideSite, unrelated, outsideGroup, openStore, sync,
  } = await withdrawalFixture(t)
  const input = { organizationId, memberId: viewer.id }
  const live = await openStore({ initialize: true })
  assert.ok(Object.isFrozen(live.roles))
  await live.loginAs(admin, ['pwd'])

  const adminReq = await live.loginAs(admin)
  const oldViewerReq = await live.loginAs(viewer, ['pwd'])
  const unvisitedViewerReq = await live.loginAs(viewer, ['pwd'])
  const unrelatedReq = await live.loginAs(unrelated, ['pwd'])
  const orgConsole = live.console
  const adminSession = await orgConsole.open(adminReq)
  const oldViewer = await orgConsole.open(oldViewerReq)
  const unrelatedSession = await orgConsole.open(unrelatedReq)
  await assertRetainedAccess(orgConsole, oldViewer)
  await assertRetainedAccess(orgConsole, unrelatedSession)

  assert.throws(() => live.roles.inspect(incoming('GET', '/synthetic-role-withdrawal'), input), roleDenied)
  assert.throws(() => live.roles.inspect(oldViewerReq, input), roleDenied)
  assert.throws(() => live.roles.inspect(adminReq, { ...input, organizationId: 'other-org' }), roleDenied)
  for (const member of [admin, outsideSite, outsideGroup]) {
    assert.throws(() => live.roles.inspect(adminReq, { ...input, memberId: member.id }), roleDenied)
  }

  const inspected = live.roles.inspect(adminReq, input)
  assert.equal(inspected.organizationId, organizationId)
  assert.equal(inspected.memberId, viewer.id)
  assert.deepEqual([...inspected.permissions].sort(), ['device.read', 'export'])
  assert.equal(typeof inspected.revision, 'string')
  assert.ok(inspected.revision.length > 0)
  const exportChange = { ...input, revision: inspected.revision, permission: 'export' }
  const replacementAdmin = await live.loginAs(admin)
  assert.throws(() => live.roles.withdraw(replacementAdmin, exportChange), roleDenied)
  assert.throws(() => live.roles.withdraw(adminReq, { ...exportChange, permission: 'session.run' }), roleDenied)
  assert.equal(live.store.read().generation, 0)
  assert.deepEqual(live.roles.withdraw(adminReq, exportChange), {
    generation: 1, memberId: viewer.id, permission: 'export',
  })

  await assert.rejects(orgConsole.open(oldViewerReq), sessionDenied)
  await assert.rejects(orgConsole.open(unvisitedViewerReq), sessionDenied)
  await assert.rejects(orgConsole.list(oldViewer), sessionDenied)
  const reloginReq = await live.loginAs(viewer, ['pwd'])
  const relogin = await orgConsole.open(reloginReq)
  await assert.rejects(orgConsole.exportRows(relogin), permissionDenied)
  assert.deepEqual(await orgConsole.list(relogin), [])

  const next = live.roles.inspect(adminReq, input)
  assert.deepEqual(next.permissions, ['device.read'])
  assert.notEqual(next.revision, inspected.revision)
  const readChange = { ...input, revision: next.revision, permission: 'device.read' }
  assert.throws(() => live.roles.withdraw(adminReq, { ...readChange, revision: inspected.revision }), roleDenied)
  assert.equal(live.store.read().generation, 1)
  assert.deepEqual(live.roles.withdraw(adminReq, readChange), {
    generation: 2, memberId: viewer.id, permission: 'device.read',
  })
  await assert.rejects(orgConsole.open(reloginReq), sessionDenied)
  await assert.rejects(orgConsole.exportRows(relogin), sessionDenied)
  await assertRetainedAccess(orgConsole, unrelatedSession)
  assert.deepEqual((await orgConsole.review(adminSession)).rows.find(row => row.id === viewer.id).permissions,
    ['member.read'])

  const reopened = await openStore({ minimumGeneration: 2 })
  assert.equal(reopened.store.read().generation, 2)
  assert.throws(() => reopened.roles.inspect(adminReq, input), roleDenied)

  async function assertPersisted() {
    const adminLogin = await reopened.loginAs(admin)
    const review = await reopened.console.review(await reopened.console.open(adminLogin))
    assert.deepEqual(review.rows.find(row => row.id === viewer.id).permissions, ['member.read'])
    assert.deepEqual(review.rows.find(row => row.id === unrelated.id).permissions,
      ['member.read', 'device.read', 'export'])
    assert.deepEqual(reopened.roles.inspect(adminLogin, input).permissions, [])

    const session = await reopened.console.open(await reopened.loginAs(viewer, ['pwd']))
    await assert.rejects(reopened.console.list(session), permissionDenied)
    await assert.rejects(reopened.console.exportRows(session), permissionDenied)
    await assertRetainedAccess(reopened.console,
      await reopened.console.open(await reopened.loginAs(unrelated, ['pwd'])))
  }

  await assertPersisted()
  await sync()
  assert.deepEqual(directory.resolve({ issuer: viewer.issuer, subject: viewer.subject }).permissions,
    ['member.read', 'device.read', 'export', 'session.run'])
  await assertPersisted()
})
