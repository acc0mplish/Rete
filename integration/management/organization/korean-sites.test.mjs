import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'
import { createOrganizationDirectory } from './directory.mjs'
import { createRegistryAccess } from './registry-access.mjs'
import { createSessions } from './session.mjs'

test('Korean site grants scope registry reads by exact site and group', async t => {
  const site = '서울 연구소'
  const otherSite = '서울  연구소'
  const organizationId = 'org'
  const now = 1_800_000_000_000
  const clock = () => now
  const member = {
    id: 'operator', issuer: 'fixture', subject: 'operator', label: 'Operator',
    role: 'admin', sites: [],
  }
  const devices = [
    { id: 'visible', name: 'Visible device', site, generation: 1, fingerprint: 'a'.repeat(64) },
    { id: 'hidden', name: 'Hidden device', site: otherSite, generation: 1, fingerprint: 'b'.repeat(64) },
  ]
  const registry = createRegistry({
    db: ':memory:',
    organization: { id: organizationId, label: 'Synthetic organization' },
    sites: [site, otherSite].map(id => ({ id, label: id })),
    devices,
    members: [member],
  })
  t.after(() => registry.close())

  const inventory = devices.map(({ id, site: siteId, generation }) => {
    const { editVersion } = registry.detail(member, id).device
    registry.assign(member, { targets: [{ id, editVersion }], changes: { group: 'lab' } })
    const { group } = registry.detail(member, id).device
    return { id, siteId, groupId: group.id, generation }
  })
  const account = {
    ...member, organizationId, enabled: true, source: 'local',
    permissions: ['device.read', 'export'], sites: [site],
    groups: inventory.map(({ groupId }) => groupId),
  }
  const directoryFor = account => createOrganizationDirectory({ organizationId, accounts: [account], clock })
  const authenticate = () => ({
    organizationId, issuer: member.issuer, subject: member.subject, mfa: true, sessionRevision: 'login',
  })
  const directory = directoryFor(account)
  const sessions = createSessions({ organizationId, directory, authenticate, clock })
  const token = await sessions.open({})
  const { resolveActor } = await sessions.current(token)
  const accessFor = resolveActor => createRegistryAccess({
    registry, organizationId, resolveActor, inventory: () => inventory, clock,
  })
  const access = accessFor(resolveActor)
  const row = { id: 'visible', name: 'Visible device', siteId: site, groupId: inventory[0].groupId }

  assert.deepEqual(access.list(token), [row])
  assert.deepEqual(access.detail(token, 'visible'), row)
  assert.deepEqual(access.exportRows(token), [row])
  assert.deepEqual(access.list(token, 'hidden'), [])
  for (const id of ['hidden', 'missing']) {
    assert.throws(() => access.detail(token, id), { status: 404, code: 'not-found' })
  }

  const actor = resolveActor()
  for (const sites of [[otherSite], []]) {
    const narrowed = accessFor(() => ({ ...actor, sites }))
    assert.throws(() => narrowed.detail(token, 'visible'), { status: 404, code: 'not-found' })
  }

  for (const invalid of ['   ', '*', '서울*', '서울/연구소', '서울\t연구소']) {
    const malformed = { ...account, sites: [site, invalid] }
    assert.throws(() => directoryFor(malformed), { status: 400, code: 'invalid-organization-directory' })
    const invalidSessions = createSessions({
      organizationId, directory: { resolve: () => ({ ...actor, sites: malformed.sites }) },
      authenticate, clock,
    })
    await assert.rejects(invalidSessions.open({}), { status: 403, code: 'organization-membership-required' })
    const denied = accessFor(() => ({ ...actor, sites: malformed.sites }))
    assert.throws(() => denied.list(token), { status: 403, code: 'forbidden' })
    assert.throws(() => denied.detail(token, 'visible'), { status: 403, code: 'forbidden' })
    assert.throws(() => denied.exportRows(token), { status: 403, code: 'forbidden' })
  }

  assert.throws(() => directoryFor({ ...account, groups: [site] }), {
    status: 400, code: 'invalid-organization-directory',
  })
  assert.throws(() => access.detail(token, site), { status: 404, code: 'not-found' })
})
