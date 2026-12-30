import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createOrganizationConsole } from './organization/console.mjs'
import { createOrganizationDirectory } from './organization/directory.mjs'

const organizationId = 'example-org'
const issuer = 'fixture-issuer'
const syncedAt = 1_800_000_000_000
const request = Object.freeze({ role: 'admin', mfa: true })
const failure = status => ({ status })

function setup(t, { extraMembers = 0, alterList } = {}) {
  let now = syncedAt + 1
  const clock = () => now
  const members = [
    { id: 'admin', issuer, subject: 'admin-subject', label: 'Operator', role: 'admin', sites: ['s1'] },
    { id: 'viewer', issuer, subject: 'viewer-subject', label: 'Observer', role: 'viewer', sites: ['s1'] },
    { id: 'hidden', issuer, subject: 'hidden-subject', label: 'Outside', role: 'viewer', sites: ['s2'] },
  ]
  const devices = ['s1', 's1', 's2'].map((site, index) => ({
    id: `pc${index + 1}`, name: `Synthetic ${index + 1}`, site, generation: 1,
    fingerprint: String(index + 1).repeat(64),
  }))
  const registry = createRegistry({
    db: ':memory:',
    organization: { id: organizationId, label: 'Synthetic' },
    sites: [{ id: 's1', label: 'North' }, { id: 's2', label: 'South' }],
    members,
    devices,
  })
  t.after(() => registry.close())
  const inventoryRows = devices.map(({ id, site, generation }, index) => {
    const { editVersion } = registry.detail(members[0], id).device
    registry.assign(members[0], {
      targets: [{ id, editVersion }], changes: { group: `Group ${index + 1}` },
    })
    const groupId = registry.detail(members[0], id).device.group.id
    return Object.freeze({ id, siteId: site, groupId, generation })
  })
  const accounts = members.map((member, index) => ({
    ...member, organizationId, source: 'oidc', enabled: true,
    groups: [inventoryRows[index === 2 ? 2 : 0].groupId],
    permissions: index === 0 ? ['member.read', 'device.read', 'export'] : ['device.read', 'session.run'],
  }))
  for (let index = 0; index < extraMembers; index++) {
    accounts.push({ ...accounts[1], id: `extra-${index}`, subject: `extra-subject-${index}` })
  }
  const directory = createOrganizationDirectory({ organizationId, accounts, clock })
  function sync(at, includeAdmin = true) {
    directory.syncOidc({ organizationId, issuer, at, records: accounts
      .filter(account => includeAdmin || account.id !== 'admin')
      .map(({ subject }) => ({ subject, active: true })) })
  }
  sync(syncedAt)
  let login = { issuer, subject: members[0].subject, mfa: true, sessionRevision: 'login-1' }
  let onInventory
  let currentInventory = inventoryRows
  let authenticateNext
  const authenticate = async req => {
    if (req !== request) return null
    const hook = authenticateNext
    authenticateNext = undefined
    if (hook) await hook()
    return login
  }
  const makeConsole = () => createOrganizationConsole({
    organizationId, directory: alterList ? { ...directory, list: () => alterList(directory.list()) } : directory,
    authenticate, registry, clock,
    inventory() {
      onInventory?.()
      return currentInventory
    },
  })
  return {
    console: makeConsole(), makeConsole, inventoryRows,
    setLogin: value => { login = value },
    changeLogin: patch => { login = { ...login, ...patch } },
    setTime: value => { now = value },
    revokeAdmin: () => sync(now, false),
    onRead: callback => { onInventory = callback },
    setInventory: rows => { currentInventory = rows },
    delayLogin: hook => { authenticateNext = hook },
  }
}

test('review returns only the frozen scoped summary and the verified login revision', async t => {
  const fixture = setup(t, {
    alterList: ([admin, viewer, hidden]) => [admin,
      { ...viewer, syncedAt: syncedAt - 1 }, { ...hidden, syncedAt: 1 },
      { ...viewer, id: 'partial', groups: [...viewer.groups, 'outside'] }],
  })
  const session = await fixture.console.open(request)
  const review = await fixture.console.review(session)
  assert.deepEqual(review, {
    organizationId, principalId: 'admin', scopeRevision: 'login-1',
    checkedAt: syncedAt + 1, directorySyncedAt: syncedAt - 1,
    rows: [
      { id: 'admin', label: 'Operator', role: 'admin', siteCount: 1, groupCount: 1,
        permissions: ['member.read', 'device.read', 'export'] },
      { id: 'viewer', label: 'Observer', role: 'viewer', siteCount: 1, groupCount: 1,
        permissions: ['device.read'] },
    ],
  })
  assert.ok([review, review.rows, ...review.rows, ...review.rows.map(row => row.permissions)]
    .every(Object.isFrozen))
})

test('registry reads and export omit other sites and groups', async t => {
  const { console, inventoryRows } = setup(t)
  const session = await console.open(request)
  const row = { id: 'pc1', name: 'Synthetic 1', siteId: 's1', groupId: inventoryRows[0].groupId }
  assert.deepEqual(await console.list(session, 'synthetic'), [row])
  assert.deepEqual(await console.list(session, 'Synthetic 2'), [])
  assert.deepEqual(await console.detail(session, 'pc1'), row)
  assert.deepEqual(await console.exportRows(session), [row])
  await assert.rejects(console.detail(session, 'pc2'), failure(404))
  await assert.rejects(console.detail(session, 'pc3'), failure(404))
})

test('unverified claims, forged handles, missing MFA and replay are denied', async t => {
  const fixture = setup(t)
  const { console } = fixture
  await assert.rejects(console.open({ ...request }), failure(401))
  fixture.changeLogin({ mfa: false })
  await assert.rejects(console.open(request), failure(403))
  fixture.changeLogin({ mfa: true })
  const session = await console.open(request)
  await assert.rejects(console.review({ ...session }), failure(401))
  await assert.rejects(fixture.makeConsole().review(session), failure(401))
  await console.close(session)
  await assert.rejects(console.list(session), failure(401))
  const replaced = await console.open(request)
  fixture.changeLogin({ sessionRevision: 'login-2' })
  await assert.rejects(console.review(replaced), failure(401))
  fixture.changeLogin({ sessionRevision: 'login-1' })
  await assert.rejects(console.review(replaced), failure(401))
})

test('current directory role wins and exact issuer and organization are required', async t => {
  const fixture = setup(t)
  fixture.changeLogin({ subject: 'viewer-subject', role: 'admin', permissions: ['member.read'] })
  const session = await fixture.console.open(request)
  await assert.rejects(fixture.console.review(session), failure(403))
  fixture.changeLogin({ issuer: 'different-issuer' })
  await assert.rejects(fixture.console.list(session), failure(403))
  fixture.changeLogin({ issuer, organizationId: 'different-org' })
  await assert.rejects(fixture.console.open(request), failure(401))
})

test('expiry and directory revocation during final verification discard registry results', async t => {
  const fixture = setup(t)
  const { console } = fixture
  const session = await console.open(request)
  fixture.onRead(() => fixture.delayLogin(() => fixture.setLogin(null)))
  await assert.rejects(console.list(session), failure(401))
  fixture.onRead(undefined)
  fixture.setLogin({ issuer, subject: 'admin-subject', mfa: true, sessionRevision: 'login-2' })
  const next = await console.open(request)
  fixture.onRead(() => fixture.delayLogin(() => fixture.revokeAdmin()))
  await assert.rejects(console.detail(next, 'pc1'), failure(403))
  await assert.rejects(console.review(next), failure(401))
})

test('stale authority blocks exports while review reports the original sync', async t => {
  const fixture = setup(t)
  const session = await fixture.console.open(request)
  fixture.setTime(syncedAt + 300_000)
  assert.equal((await fixture.console.exportRows(session)).length, 1)
  fixture.setTime(syncedAt + 300_001)
  await assert.rejects(fixture.console.exportRows(session), { code: 'directory-stale' })
  assert.equal((await fixture.console.review(session)).directorySyncedAt, syncedAt)
})

test('oversized or malformed visible summaries are rejected', async t => {
  const oversized = setup(t, { extraMembers: 199 }).console
  await assert.rejects(oversized.review(await oversized.open(request)), failure(409))
  const malformed = setup(t, {
    alterList: ([admin]) => [{ ...admin, permissions: ['invented'] }],
  }).console
  await assert.rejects(malformed.review(await malformed.open(request)), failure(409))
})

test('a changed visible scope during final login verification invalidates the list', async t => {
  const fixture = setup(t)
  const session = await fixture.console.open(request)
  fixture.onRead(() => fixture.delayLogin(() => {
    fixture.onRead(undefined)
    fixture.setInventory(fixture.inventoryRows.slice(1))
  }))
  await assert.rejects(fixture.console.list(session), { code: 'organization-scope-changed' })
})
