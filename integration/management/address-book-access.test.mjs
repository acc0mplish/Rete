import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createAddressBookAccess } from './registry/address-book-access.mjs'
import { targetFields } from './registry/address-book-history.mjs'
import { indexMemberTeams } from './registry/member-teams.mjs'
import { fail } from './registry/validation.mjs'

export function addressBookFixture(t, readMoveDestination) {
  const path = mkdtempSync(join(tmpdir(), 'rete-book-permissions-'))
  const handles = new Set()
  t.after(() => {
    for (const db of handles) db.close()
    rmSync(path, { recursive: true, force: true })
  })
  const members = new Map(['admin', 'editor', 'reader', 'other'].map(id => [
    id, { id, issuer: 'fixture', subject: id, sites: ['west'], revision: id + '-1' },
  ]))
  const principal = id => members.get(id)
  const scope = actor => {
    const configured = members.get(actor?.id)
    if (!configured || configured.issuer !== actor.issuer || configured.subject !== actor.subject) fail(403, 'no-membership')
    return { configured, revision: configured.revision, admin: actor.id === 'admin', allowed: new Set(configured.sites) }
  }
  let now = 100
  let teams = [{ id: 'team', label: 'Team', memberIds: ['editor', 'reader', 'other'] }]
  const target = { relayId: 'relay-a', code: '1234', binding: randomUUID(), siteId: 'west',
    groupId: null, generation: 1, scopeEpoch: 1 }
  const twin = { ...target, relayId: 'relay-b', binding: randomUUID() }
  const version = 'a'.repeat(64)
  const initial = {
    authorityEpoch: 1, revoked: [], grants: [],
    devices: [target, twin].map(device => ({ ...device, organizationId: 'org', alias: 'Original',
      editVersion: version, state: 'active', retainUntil: 1000, teamIds: ['team'] })),
  }
  function open(seed) {
    const db = new DatabaseSync(join(path, 'book.sqlite'))
    handles.add(db)
    const book = createAddressBookAccess({
      db, initial: seed, readMoveDestination, now: () => now, memberTeams: () => indexMemberTeams(teams),
      organizationId: 'org', members, scope, retentionMs: 50, retainUntilFor: () => 1000,
    })
    return { ...book, db, close() { db.close(); handles.delete(db) } }
  }
  const request = (actor, action, editVersion, fields = {}) => ({
    action, target, editVersion, operationId: randomUUID(), scopeRevision: scope(principal(actor)).revision, ...fields,
  })
  const share = (recipientId, rights = ['read', 'edit', 'reshare'], expiresAt = 900) =>
    ({ recipientId, recipientRevision: scope(principal(recipientId)).revision, rights, expiresAt, teamId: 'team' })
  const read = (book, actor, requested = target) => book.retention.read(principal(actor), {
    target: requested, scopeRevision: scope(principal(actor)).revision,
  })
  return { book: open(initial), open, principal, request, share, read, target, twin, version, members,
    setNow: value => { now = value }, setTeams: value => { teams = value } }
}

export const hidden = { status: 404, code: 'not-found' }
export const stale = { status: 409, code: 'stale-address-book' }

const accessTest = process.argv[1] === fileURLToPath(import.meta.url) ? test : () => {}

accessTest('edit uses a current grant, isolates duplicate codes across relays and survives restart', t => {
  const { book, open, principal, request, share, read, twin, version } = addressBookFixture(t)
  const edit = request('editor', 'edit', version, { alias: 'Edited' })
  assert.throws(() => book.change(principal('editor'), edit), hidden)
  const granted = book.change(principal('admin'), request('admin', 'grant', version, share('editor')))
  const twinGrant = book.change(principal('admin'), request('admin', 'grant', version, {
    ...share('editor', ['read']), target: twin,
  }))
  assert.deepEqual(read(book, 'editor', twin).rights, ['read'])
  assert.throws(() => book.change(principal('editor'), { ...edit, target: twin, editVersion: twinGrant.editVersion }), hidden)
  assert.throws(() => book.change(principal('editor'), edit), stale)
  edit.editVersion = granted.editVersion
  const edited = book.change(principal('editor'), edit)
  book.close()

  const reopened = open()
  assert.deepEqual(reopened.change(principal('editor'), edit), edited)
  assert.throws(() => reopened.change(principal('editor'), { ...edit, alias: 'Changed payload' }), stale)
  assert.equal(read(reopened, 'editor').alias, 'Edited')
  assert.equal(read(reopened, 'editor', twin).alias, 'Original')
  assert.deepEqual(reopened.retention.history(principal('admin'), 'admin-1').map(event => event.action),
    ['grant', 'grant', 'edit'])
})

accessTest('same-site edits conceal stale bindings and other relays without edit authority', t => {
  const { book, principal, request, share, target, twin, version } = addressBookFixture(t)
  const edit = request('editor', 'edit', version, { alias: 'Probe' })
  const probe = (target, scopeRevision = edit.scopeRevision) =>
    () => book.change(principal('editor'), { ...edit, target, scopeRevision })
  const forged = { ...target, binding: randomUUID() }
  for (const candidate of [forged, target, { ...target, code: '9999' }]) {
    assert.throws(probe(candidate), hidden)
    assert.throws(probe(candidate, 'old'), hidden)
  }
  book.change(principal('admin'), request('admin', 'grant', version, share('editor')))
  assert.throws(probe({ ...target, relayId: twin.relayId }), hidden)
  assert.throws(probe(twin, 'old'), hidden)
  assert.throws(probe(forged), stale)
  assert.throws(probe(target, 'old'), stale)
})

accessTest('audit failure rolls back edit, version and receipt together', t => {
  const { book, principal, request, share, read, version } = addressBookFixture(t)
  const grant = book.change(principal('admin'), request('admin', 'grant', version, share('editor')))
  const edit = request('editor', 'edit', grant.editVersion, { alias: 'Edited' })
  book.db.exec(`CREATE TRIGGER reject_audit BEFORE INSERT ON address_book_audit BEGIN
    SELECT RAISE(ABORT, 'audit blocked');
  END`)
  assert.throws(() => book.change(principal('editor'), edit), /audit blocked/)
  assert.equal(read(book, 'editor').alias, 'Original')
  assert.equal(read(book, 'editor').editVersion, grant.editVersion)
  assert.equal(book.db.prepare('SELECT count(*) AS n FROM address_book_operation').get().n, 1)
  book.db.exec('DROP TRIGGER reject_audit')
  book.change(principal('editor'), edit)
  assert.equal(read(book, 'editor').alias, 'Edited')
})

accessTest('retention move invalidates saved grant scope even on return to the same site', t => {
  const destination = { siteId: 'west', groupId: 'b'.repeat(64) }
  const { book, principal, request, share, read, target, version } = addressBookFixture(t, lookup => ({
    ...lookup, destination, version: 'c'.repeat(64), allowed: true,
    sourcePolicy: 'west-default', destinationPolicy: 'west-group',
  }))
  const command = request('admin', 'grant', version, share('editor'))
  const root = book.change(principal('admin'), command)
  const cached = read(book, 'editor')
  const input = { action: 'move', target, scopeRevision: 'admin-1', editVersion: root.editVersion, destination }
  const { previewToken } = book.retention.previewMove(principal('admin'), input)
  const move = book.retention.change(principal('admin'), { ...input, previewToken })
  const moved = Object.fromEntries(targetFields.map(field => [field, cached[field]]))
  Object.assign(moved, { groupId: 'b'.repeat(64), scopeEpoch: move.scopeEpoch })
  assert.equal(read(book, 'editor'), null)
  assert.equal(read(book, 'editor', moved), null)
  assert.throws(() => book.change(principal('admin'), { ...command, operationId: randomUUID() }), hidden)
  principal('admin').sites = []
  assert.throws(() => book.change(principal('admin'), command), hidden)
  principal('admin').sites = ['west']
  assert.throws(() => book.change(principal('admin'), command), stale)
  assert.throws(() => book.change(principal('editor'), request('editor', 'edit', cached.editVersion, {
    target: cached, alias: 'Stale',
  })), hidden)
})
