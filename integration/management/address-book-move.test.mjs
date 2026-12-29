import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAddressBookRetention } from './registry/address-book-retention.mjs'
import { indexMemberTeams } from './registry/member-teams.mjs'
import { createTeamBook, reconcileTeamBook } from './registry/team-book.mjs'

const admin = { id: 'admin', subject: 'admin', issuer: 'fixture' }
const reader = { ...admin, id: 'reader', subject: 'reader' }
const target = {
  relayId: 'relay-a', code: '1234', binding: '10000000-0000-4000-8000-000000000001',
  siteId: 'west', groupId: null, generation: 1, scopeEpoch: 1,
}
const row = {
  ...target, organizationId: 'org', state: 'active', editVersion: 'a'.repeat(64),
  alias: 'Synthetic alias', retainUntil: 1000, teamIds: ['team'],
}
const grant = {
  id: '10000000-0000-4000-8000-000000000002', organizationId: 'org', authorityEpoch: 1,
  target, teamId: 'team', state: 'active', parentId: null, issuerId: admin.id,
  recipientId: reader.id, issuerRevision: 'admin-1', recipientRevision: 'reader-1',
  startsAt: 1, expiresAt: 900, rights: ['read', 'edit', 'reshare'],
}
const stale = { status: 409, code: 'stale-address-book' }

function fixture(t) {
  const path = mkdtempSync(join(tmpdir(), 'rete-book-move-'))
  const handles = new Set()
  t.after(() => {
    for (const db of handles) db.close()
    rmSync(path, { recursive: true, force: true })
  })
  const members = new Map([[admin.id, admin], [reader.id, reader]])
  const memberTeams = indexMemberTeams([{ id: 'team', label: 'Team', memberIds: [reader.id] }])
  let sites = ['west', 'east']
  let revision = 'admin-1'
  const scope = principal => {
    const configured = members.get(principal.id)
    if (!configured || configured.subject !== principal.subject) {
      throw Object.assign(new Error('forbidden'), { status: 403 })
    }
    const admin = configured.id === 'admin'
    return { configured, admin, allowed: new Set(admin ? sites : ['west']), revision: admin ? revision : 'reader-1' }
  }
  function open(initialize = false) {
    const db = new DatabaseSync(join(path, 'book.sqlite'))
    handles.add(db)
    if (initialize) {
      db.exec('CREATE TABLE snapshot (body TEXT); CREATE TABLE audit (body TEXT)')
      db.prepare('INSERT INTO snapshot VALUES (?)').run(JSON.stringify({
        organizationId: 'org', now: 100, authorityEpoch: 1, devices: [row], grants: [grant], revoked: [],
      }))
    }
    const body = () => db.prepare('SELECT body FROM snapshot').get().body
    const current = () => JSON.parse(body())
    const transaction = operation => {
      db.exec('BEGIN IMMEDIATE')
      try {
        const result = operation()
        db.exec('COMMIT')
        return result
      } catch (error) {
        db.exec('ROLLBACK')
        throw error
      }
    }
    const book = createAddressBookRetention({
      organizationId: 'org', scope, members, retentionMs: 50, retainUntilFor: () => row.retainUntil,
      readMoveDestination: lookup => ({
        ...lookup, destination: lookup.destination.siteId === 'east' ? east : { siteId: 'west', groupId: null },
        version: 'c'.repeat(64), allowed: true, sourcePolicy: 'current', destinationPolicy: 'next',
      }),
      transact: operation => transaction(() => {
        const before = body()
        const snapshot = JSON.parse(before)
        snapshot.revoked = new Set(snapshot.revoked)
        snapshot.memberTeams = memberTeams
        const events = db.prepare('SELECT body FROM audit ORDER BY rowid').all().map(({ body }) => JSON.parse(body))
        const count = events.length
        const result = operation(snapshot, events)
        const { memberTeams: teams, revoked, ...state } = snapshot
        const after = JSON.stringify({ ...state, revoked: [...revoked] })
        if (after !== before) db.prepare('UPDATE snapshot SET body = ?').run(after)
        for (const event of events.slice(count)) db.prepare('INSERT INTO audit VALUES (?)').run(JSON.stringify(event))
        return result
      }),
    })
    reconcileTeamBook(db)
    const { teamBook, withActiveGrant } = createTeamBook({
      db, organizationId: 'org', startup: 'fixture', memberTeams, scope, transact: transaction,
      findBound: { get(code) {
        const found = current().devices.find(row => row.relayId === 'relay-a' &&
          row.code === code && row.state === 'active')
        return found && { ...found, id: code, site: found.siteId, fingerprint: 'fixture' }
      } },
      inScope: (row, allowed) => allowed.has(row.site),
      allSites: new Set(['west', 'east']),
      assignments: { project: () => current().devices[0] },
    })
    return { db, book, current, teamBook, withActiveGrant, close() { db.close(); handles.delete(db) } }
  }
  return { open, restrict(next, version) { sites = next; revision = version } }
}

const command = (action, overrides = {}) => ({
  action, target, editVersion: row.editVersion, scopeRevision: 'admin-1', ...overrides,
})
const east = { siteId: 'east', groupId: 'b'.repeat(64) }
const read = (book, target) => book.read(reader, { target, scopeRevision: 'reader-1' })

test('competing revisions, scoped reassignment and restart invalidate both read paths', t => {
  const { open, restrict } = fixture(t)
  const first = open(true), second = open()
  const { teamBook, withActiveGrant, book } = first
  const item = teamBook(admin, {
    action: 'share', revision: teamBook(admin).revision, id: row.code, teamId: 'team', editVersion: row.editVersion,
  }).items[0]
  const shortcut = { grant: item.grantId, device: row.code, generation: 1, siteId: 'west', team: 'team' }
  assert.equal(withActiveGrant(shortcut, () => 'visible'), 'visible')
  assert.equal(read(book, target).alias, row.alias)
  restrict(['west'], 'admin-2')
  assert.throws(() => book.change(admin, command('move', { destination: east })), stale)
  assert.throws(() => book.change(admin, command('move', {
    destination: east, scopeRevision: 'admin-2',
  })), { status: 404 })
  restrict(['west', 'east'], 'admin-3')
  const move = command('move', { destination: east, scopeRevision: 'admin-3' })
  first.db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => second.book.change(admin, move), /locked/)
  } finally {
    first.db.exec('ROLLBACK')
  }
  assert.equal(book.history(admin, 'admin-3').length, 0)
  move.previewToken = book.previewMove(admin, move).previewToken
  const moved = book.change(admin, move)
  const updated = { ...target, ...east, scopeEpoch: moved.scopeEpoch }
  assert.throws(() => second.book.change(admin, { ...move, target: updated }), stale)
  // Return to the old scope before reading the old shortcut.
  const back = command('move', {
    target: updated, editVersion: moved.editVersion, scopeRevision: 'admin-3',
    destination: { siteId: 'west', groupId: null },
  })
  book.change(admin, { ...back, previewToken: book.previewMove(admin, back).previewToken })
  assert.throws(() => second.book.change(admin, move), stale)
  assert.throws(() => withActiveGrant(shortcut, () => assert.fail('revived')), { status: 404 })
  assert.deepEqual(teamBook(reader).items, [])
  first.close()
  second.close()
  const reopened = open()
  assert.equal(read(reopened.book, target), null)
  assert.equal(read(reopened.book, updated), null)
  assert.equal(read(reopened.book, { ...target, scopeEpoch: 3 }), null)
  assert.deepEqual(reopened.current().revoked, [grant.id])
  assert.deepEqual(reopened.book.history(admin, 'admin-3').map(event => [event.previousSite, event.siteId]), [
    ['west', 'east'], ['east', 'west'],
  ])
  restrict(['west'], 'admin-4')
  assert.deepEqual(reopened.book.history(admin, 'admin-4'), [])
})

test('audit write failure rolls back row changes and grant retirement', t => {
  const { db, book, current } = fixture(t).open(true)
  db.exec("CREATE TRIGGER reject_audit BEFORE INSERT ON audit BEGIN SELECT RAISE(ABORT, 'audit failure'); END")
  const before = current()
  const move = command('move', { destination: east })
  assert.throws(() => book.change(admin, { ...move, previewToken: book.previewMove(admin, move).previewToken }),
    /audit failure/)
  assert.throws(() => book.change(admin, command('delete')), /audit failure/)
  assert.deepEqual(current(), before)
  assert.equal(read(book, target).alias, row.alias)
  assert.deepEqual(book.trash(admin, 'admin-1'), [])
  assert.deepEqual(book.history(admin, 'admin-1'), [])
})

test('trash, recovery and grant revocation persist across reopen', t => {
  const { open } = fixture(t)
  const first = open(true)
  const deleted = first.book.change(admin, command('delete'))
  first.close()
  const restore = target => command('restore', { target, editVersion: target.editVersion })
  const second = open()
  assert.deepEqual(second.book.trash(admin, 'admin-1'), [deleted])
  const restored = second.book.change(admin, restore(deleted))
  second.close()
  const third = open()
  assert.deepEqual(third.book.trash(admin, 'admin-1'), [])
  const current = third.current().devices[0]
  assert.equal(current.state, 'active')
  assert.equal(current.editVersion, restored.editVersion)
  assert.deepEqual(third.current().grants, [])
  assert.deepEqual(third.current().revoked, [grant.id])
  assert.equal(read(third.book, { ...target, scopeEpoch: restored.scopeEpoch }), null)
  assert.deepEqual(third.book.history(admin, 'admin-1').map(event => event.action), ['delete', 'restore'])
  const again = third.book.change(admin, command('delete', { target: current, editVersion: current.editVersion }))
  const corrupted = third.current()
  corrupted.now = again.recoverUntil + 1
  delete corrupted.devices[0].recoverUntil
  third.db.prepare('UPDATE snapshot SET body = ?').run(JSON.stringify(corrupted))
  third.close()
  const expired = open()
  assert.throws(() => expired.book.change(admin, restore(again)), { status: 404, code: 'not-found' })
  assert.deepEqual(expired.book.trash(admin, 'admin-1'), [])
  assert.deepEqual(expired.current(), corrupted)
})
