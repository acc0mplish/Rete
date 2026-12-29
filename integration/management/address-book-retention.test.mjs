import assert from 'node:assert/strict'
import test from 'node:test'
import { createAddressBookRetention } from './registry/address-book-retention.mjs'
import { indexMemberTeams } from './registry/member-teams.mjs'

const uuid = number => `10000000-0000-4000-8000-${String(number).padStart(12, '0')}`
const target = {
  relayId: 'relay-a', code: '1234', binding: uuid(1), siteId: 'west',
  groupId: null, generation: 1, scopeEpoch: 1,
}
const other = { ...target, relayId: 'relay-b', binding: uuid(2) }
const admin = { id: 'admin', subject: 'admin', issuer: 'fixture' }
const reader = { ...admin, id: 'reader', subject: 'reader' }
const revision = 'current'
const denied = { status: 404, code: 'not-found' }

function fixture() {
  const members = new Map([[admin.id, admin], [reader.id, reader]])
  const memberTeams = indexMemberTeams([{ id: 'team', label: 'Team', memberIds: [reader.id] }])
  const access = new Map([[admin.id, ['west']], [reader.id, ['west']]])
  const scope = principal => {
    const configured = members.get(principal.id)
    if (!configured || configured.subject !== principal.subject) {
      throw Object.assign(new Error('forbidden'), { status: 403 })
    }
    return { configured, revision, admin: configured === admin, allowed: new Set(access.get(configured.id)) }
  }
  const row = {
    ...target, organizationId: 'org', alias: 'Synthetic alias', state: 'active',
    editVersion: 'a'.repeat(64), retainUntil: 130, teamIds: ['team'],
  }
  const grant = {
    id: uuid(3), organizationId: 'org', authorityEpoch: 1, target, teamId: 'team',
    state: 'active', parentId: null, issuerId: admin.id, recipientId: reader.id,
    issuerRevision: revision, recipientRevision: revision, startsAt: 90, expiresAt: 105, rights: ['read'],
  }
  let snapshot = {
    organizationId: 'org', now: 100, authorityEpoch: 1, memberTeams, revoked: new Set(),
    devices: [row, { ...row, ...other, alias: 'Other relay', retainUntil: 200 },
      { ...row, organizationId: 'foreign' }, { ...row, siteId: 'east', code: '5678' }],
    grants: [grant, { ...grant, id: uuid(4), target: other, expiresAt: 190 }],
  }
  let audit = []
  const book = createAddressBookRetention({
    organizationId: 'org', scope, members, retentionMs: 10,
    retainUntilFor: ({ relayId }) => relayId === other.relayId ? 200 : 130,
    transact(operation) {
      const draft = structuredClone(snapshot)
      const events = structuredClone(audit)
      const result = operation(draft, events)
      snapshot = draft
      audit = events
      return result
    },
  })
  const read = target => book.read(reader, { target, scopeRevision: revision })
  const change = (action, row) => book.change(admin, {
    action, target: row, editVersion: row.editVersion, scopeRevision: revision,
  })
  return { book, row, access, read, change, saved: () => snapshot, time: now => { snapshot.now = now } }
}

test('grant expiry, exclusive trash expiry and scoped physical purge', () => {
  const { book, row, access, read, change, saved, time } = fixture()
  assert.equal(read(target).alias, row.alias)
  time(105)
  assert.equal(read(target), null)
  assert.equal(read(other).alias, 'Other relay')
  const deleted = change('delete', row)
  assert.equal(deleted.recoverUntil, 115)
  assert.deepEqual(book.trash(admin, revision), [deleted])
  assert.throws(() => book.trash(reader, revision), { status: 403 })
  access.set(admin.id, ['east'])
  assert.deepEqual(book.trash(admin, revision), [])
  assert.throws(() => change('restore', deleted), denied)
  assert.deepEqual(book.history(admin, revision), [])
  access.set(admin.id, ['west'])
  time(114)
  assert.equal(book.purge(admin, revision), 0)
  time(115)
  assert.deepEqual(book.trash(admin, revision), [])
  assert.throws(() => change('restore', deleted), denied)
  assert.equal(book.purge(admin, revision), 1)
  assert.equal(book.purge(admin, revision), 0)
  assert.deepEqual(saved().devices.map(row => [row.organizationId, row.relayId, row.siteId]), [
    ['org', 'relay-b', 'west'], ['foreign', 'relay-a', 'west'], ['org', 'relay-a', 'east'],
  ])
  assert.equal(read(other).alias, 'Other relay')
  assert.deepEqual(book.history(admin, revision).map(event => event.action), ['delete', 'purge'])
  assert.ok(saved().revoked.has(uuid(3)))
  assert.ok(!JSON.stringify(book.history(admin, revision)).includes(row.alias))
})

test('restoring a row retains neither teams nor previously revoked delegation', () => {
  const { book, row, read, change, saved, time } = fixture()
  const backup = structuredClone(saved().grants[0])
  saved().revoked.add(backup.id)
  const deleted = change('delete', row)
  time(104)
  const restored = change('restore', deleted)
  assert.equal(restored.scopeEpoch, 3)
  const current = { ...target, scopeEpoch: restored.scopeEpoch }
  assert.equal(read(current), null)
  assert.equal(read(target), null)
  assert.deepEqual(saved().devices[0].teamIds, [])
  assert.equal(saved().devices[0].retainUntil, 130)
  assert.ok(saved().revoked.has(backup.id))
  // Even a replay retargeted by a fixture cannot reuse the revoked ID.
  saved().devices[0].teamIds.push('team')
  saved().grants.push({ ...backup, target: current })
  assert.equal(read(current), null)
  assert.throws(() => change('restore', deleted), denied)
  const live = saved().devices[0]
  time(125)
  assert.equal(change('delete', live).recoverUntil, 130)
  time(130)
  assert.equal(book.purge(admin, revision), 1)
  assert.equal(read(other).alias, 'Other relay')
})

test('invalid active retention cannot be read, deleted, moved or purged', () => {
  for (const patch of [
    { retainUntil: undefined }, { retainUntil: Infinity }, { retainUntil: -1 },
    { retainUntil: 130.5 }, { retainUntil: 131 }, { retainUntil: 99 },
    { recoverUntil: 110 }, { deletedAt: 100 }, { state: 'unknown' },
    { scopeEpoch: -1 }, { generation: 0 },
  ]) {
    const { book, row, read, change, saved } = fixture()
    Object.assign(saved().devices[0], patch)
    const before = structuredClone(saved())
    assert.equal(read(target), null)
    assert.throws(() => change('delete', row), denied)
    assert.throws(() => change('move', row), denied)
    assert.equal(book.purge(admin, revision), 0)
    assert.deepEqual(saved(), before)
    assert.deepEqual(book.history(admin, revision), [])
  }
})

test('trash requires the committed deletion and exact policy deadlines', () => {
  const invalid = [undefined, null, Infinity, -1, 0, 109.5, '110', Number.MAX_SAFE_INTEGER + 1]
  for (const patch of [
    ...['deletedAt', 'recoverUntil', 'retainUntil'].flatMap(key => invalid.map(value => ({ [key]: value }))),
    { deletedAt: 101 }, { recoverUntil: 100 }, { recoverUntil: 109 }, { recoverUntil: 111 },
    { retainUntil: 129 }, { retainUntil: 131 }, { recoverUntil: 131 },
    { deletedAt: 99, recoverUntil: 109 }, { state: 'active' }, { teamIds: ['team'] },
  ]) {
    const { book, row, change, saved, time } = fixture()
    const deleted = change('delete', row)
    Object.assign(saved().devices[0], patch)
    const before = structuredClone(saved())
    assert.deepEqual(book.trash(admin, revision), [])
    assert.throws(() => change('restore', deleted), denied)
    assert.throws(() => change('delete', deleted), denied)
    assert.deepEqual(saved(), before)
    time(131)
    assert.equal(book.purge(admin, revision), 0)
    assert.equal(book.history(admin, revision).length, 1)
  }
})

test('missing recovery deadline after expiry never falls back to original retention', () => {
  const { book, row, change, saved, time } = fixture()
  const deleted = change('delete', row)
  time(deleted.recoverUntil + 1)
  delete saved().devices[0].recoverUntil
  assert.throws(() => change('restore', deleted), denied)
  assert.deepEqual(book.trash(admin, revision), [])
  assert.equal(saved().devices[0].state, 'deleted')
})

test('legacy snapshot without a reader stays readable and cannot move', () => {
  const { book, row, read, saved, change } = fixture()
  const before = structuredClone(saved())
  const move = { action: 'move', target, editVersion: row.editVersion,
    scopeRevision: revision, destination: { siteId: 'west', groupId: null } }
  assert.equal(read(target).alias, row.alias)
  assert.throws(() => book.previewMove(admin, move), denied)
  assert.throws(() => book.change(admin, move), denied)
  assert.deepEqual(saved(), before)
  assert.deepEqual(book.history(admin, revision), [])
  assert.equal(change('delete', row).scopeEpoch, 2)
})
