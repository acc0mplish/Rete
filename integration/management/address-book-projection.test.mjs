import assert from 'node:assert/strict'
import test from 'node:test'
import { projectAddressBook } from './registry/address-book-projection.mjs'
import { indexMemberTeams } from './registry/member-teams.mjs'

const id = number => `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const rights = ['read', 'edit', 'reshare']

function fixture() {
  const members = new Map(['admin', 'parent', 'reader', 'next'].map(id => [
    id, { id, subject: id, role: id === 'admin' ? 'admin' : 'viewer', sites: ['west'], version: 1 },
  ]))
  const scope = principal => {
    const configured = members.get(principal.id)
    if (!configured || configured.subject !== principal.subject) throw Object.assign(new Error(), { status: 403 })
    return {
      configured, allowed: new Set(configured.sites), admin: configured.role === 'admin',
      revision: `${configured.id}-${configured.version}`,
    }
  }
  const organizationId = 'org'
  const target = {
    relayId: 'relay-a', code: '1234', binding: id(1), siteId: 'west', groupId: 'a'.repeat(64),
    generation: 7, scopeEpoch: 3,
  }
  const row = {
    ...target, organizationId, state: 'active', retainUntil: 800, alias: 'Synthetic alias',
    teamIds: ['team'], editVersion: 'b'.repeat(64),
  }
  const root = {
    id: id(2), organizationId, authorityEpoch: 1, target, teamId: 'team', state: 'active', parentId: null,
    issuerId: 'admin', issuerRevision: 'admin-1', recipientId: 'parent', recipientRevision: 'parent-1',
    startsAt: 100, expiresAt: 700, rights,
  }
  const leaf = {
    ...root, id: id(3), parentId: root.id, issuerId: 'parent', issuerRevision: 'parent-1',
    recipientId: 'reader', recipientRevision: 'reader-1', startsAt: 200, expiresAt: 600,
  }
  const snapshot = {
    organizationId, authorityEpoch: 1, now: 300, devices: [row], grants: [root, leaf], revoked: new Set(),
    memberTeams: indexMemberTeams([{ id: 'team', label: 'Team', memberIds: ['parent', 'reader', 'next'] }]),
  }
  const destination = {
    rights: ['read'], teamId: 'team', expiresAt: 600, recipientId: 'next', recipientRevision: 'next-1',
  }
  const project = (query = {}, principal = members.get('reader')) =>
    projectAddressBook({ organizationId, scope, members }, principal, { ...snapshot }, {
      scopeRevision: 'reader-1', ...query,
    })
  return { target, row, root, leaf, members, snapshot, destination, project }
}

function assertHidden({ project, target, row, destination }) {
  assert.deepEqual(project(), [])
  assert.equal(project({ target }), null)
  assert.equal(project({ target, operation: 'edit', editVersion: row.editVersion }), null)
  assert.equal(project({ target, operation: 'reshare', editVersion: row.editVersion, ...destination }), null)
}

test('projects exact read, edit and reshare; probes old scope and target versions fail closed', () => {
  const { target, row, leaf, destination, project } = fixture()
  const full = { ...target, alias: row.alias, editVersion: row.editVersion, rights }
  assert.deepEqual(project(), [full])
  assert.deepEqual(project({ target }), full)
  assert.deepEqual(project({ target, operation: 'edit', editVersion: row.editVersion }), full)
  const reshare = { target, operation: 'reshare', editVersion: row.editVersion, ...destination }
  assert.deepEqual(project(reshare), full)
  for (const change of [
    { teamId: 'other' }, { recipientId: 'admin' }, { recipientRevision: 'next-old' },
    { expiresAt: 601 }, { expiresAt: 300 }, { rights: ['edit'] }, { rights: ['read', 'connect'] },
  ]) assert.equal(project({ ...reshare, ...change }), null)
  assert.equal(project({ target, operation: 'edit', editVersion: 'c'.repeat(64) }), null)
  assert.deepEqual(project({ scopeRevision: 'old' }), [])
  assert.equal(project({ target }, { id: 'reader', subject: 'other', role: 'admin' }), null)

  leaf.rights = ['read', 'edit']
  assert.deepEqual(project({ target, operation: 'edit', editVersion: row.editVersion }).rights, ['read', 'edit'])
  assert.equal(project(reshare), null)
  leaf.rights = ['read']
  assert.deepEqual(project({ target }), { ...target, alias: row.alias, rights: ['read'] })
  assert.equal(project({ target, operation: 'edit', editVersion: row.editVersion }), null)
  assert.equal(project(reshare), null)
})

const invalidations = {
  'moving device': ({ row }) => { row.state = 'moving' },
  'site change': ({ row }) => { row.siteId = 'east' },
  'group change': ({ row }) => { row.groupId = null },
  'new generation': ({ row }) => { row.generation++ },
  'move and return': ({ row }) => { row.scopeEpoch++ },
  'retention boundary': ({ snapshot, row }) => { row.retainUntil = snapshot.now },
  'leaf expiration boundary': ({ snapshot, leaf }) => { snapshot.now = leaf.expiresAt },
  'parent expiration boundary': ({ snapshot, root }) => { root.expiresAt = snapshot.now },
  'not yet valid': ({ snapshot, leaf }) => { snapshot.now = leaf.startsAt - 1 },
  'parent revocation': ({ snapshot, root }) => { snapshot.revoked.add(root.id) },
  'leaf revocation': ({ snapshot, leaf }) => { leaf.state = 'revoked' },
  'unknown parent': ({ leaf }) => { leaf.parentId = id(4) },
  'cycle': ({ root, leaf }) => {
    Object.assign(root, { issuerId: 'reader', issuerRevision: 'reader-1', parentId: leaf.id })
    Object.assign(leaf, { startsAt: root.startsAt, expiresAt: root.expiresAt })
  },
  'role cancellation': ({ members }) => { members.get('admin').role = 'viewer' },
  'stale parent scope': ({ members }) => { members.get('parent').version++ },
  'recipient site loss': ({ members }) => { members.get('reader').sites = ['east'] },
  'intermediate team loss': ({ snapshot }) => { snapshot.memberTeams.membership.delete('parent') },
  'parent cannot reshare': ({ root }) => { root.rights = ['read', 'edit'] },
  'child extends parent': ({ leaf, root }) => { leaf.expiresAt = root.expiresAt + 1 },
  'foreign grant': ({ leaf }) => { leaf.organizationId = 'other' },
  'foreign row': ({ row }) => { row.organizationId = 'other' },
}

for (const [condition, invalidate] of Object.entries(invalidations)) {
  test(condition, () => {
    const state = fixture()
    assert.equal(state.project().length, 1)
    invalidate(state)
    assertHidden(state)
  })
}

test('same code on another relay has separate alias and grant identity', () => {
  const { target, row, leaf, root, snapshot, project } = fixture()
  const other = { ...target, relayId: 'relay-b', binding: id(4) }
  snapshot.devices.push({ ...row, ...other, alias: 'Other relay alias' })
  assert.equal(project({ target: other }), null)
  assert.equal(project().length, 1)
  snapshot.grants.push(
    { ...root, id: id(5), target: other },
    { ...leaf, id: id(6), parentId: id(5), target: other },
  )
  assert.deepEqual(project().map(item => [item.relayId, item.alias]), [
    ['relay-a', row.alias], ['relay-b', 'Other relay alias'],
  ])
})

test('restoring old rows preserves revocation and cannot roll back the authority epoch', () => {
  const state = fixture()
  const { snapshot, root } = state
  const backup = structuredClone(snapshot.grants)
  snapshot.revoked.add(root.id)
  snapshot.grants = backup
  assertHidden(state)
  snapshot.authorityEpoch++
  snapshot.revoked.clear()
  assertHidden(state)
})
