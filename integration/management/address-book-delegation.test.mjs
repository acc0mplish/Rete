import assert from 'node:assert/strict'
import test from 'node:test'
import { addressBookFixture, hidden, stale } from './address-book-access.test.mjs'

test('one current parent scope supports reshare and stale competing writes fail across connections', t => {
  const { book, open, principal, request, share, read, version } = addressBookFixture(t)
  const issue = request('admin', 'grant', version, share('editor', ['read', 'reshare'], 700))
  const root = book.change(principal('admin'), issue)
  assert.throws(() => book.change(principal('editor'), request('editor', 'grant', root.editVersion, share('reader'))), hidden)
  const child = request('editor', 'reshare', root.editVersion, {
    ...share('reader', ['read'], 600), parentId: root.grantId,
  })
  assert.throws(() => book.change(principal('editor'), { ...child, rights: ['read', 'edit'] }), hidden)
  assert.throws(() => book.change(principal('editor'), { ...child, expiresAt: 701 }), hidden)
  assert.throws(() => book.change(principal('editor'), { ...child, recipientRevision: 'reader-old' }), hidden)
  const otherConnection = open()
  const competing = request('editor', 'reshare', root.editVersion, {
    ...share('other', ['read'], 600), parentId: root.grantId,
  })
  const leaf = book.change(principal('editor'), child)
  assert.throws(() => otherConnection.change(principal('editor'), competing), stale)
  assert.deepEqual(otherConnection.change(principal('editor'), child), leaf)
  assert.deepEqual(read(otherConnection, 'reader').rights, ['read'])
  assert.equal(read(otherConnection, 'other'), null)

  assert.throws(() => book.change(principal('reader'), request('reader', 'revoke', leaf.editVersion,
    { grantId: root.grantId })), hidden)
  const revoke = request('admin', 'revoke', leaf.editVersion, { grantId: root.grantId })
  const revoked = book.change(principal('admin'), revoke)
  otherConnection.close()
  book.close()
  const reopened = open()
  assert.deepEqual(reopened.change(principal('admin'), revoke), revoked)
  assert.equal(read(reopened, 'reader'), null)
  assert.equal(read(reopened, 'editor'), null)
  assert.throws(() => reopened.change(principal('editor'), child), hidden)
  assert.throws(() => reopened.change(principal('admin'), issue), hidden)
  assert.deepEqual(reopened.retention.history(principal('admin'), 'admin-1').map(event => event.action),
    ['grant', 'reshare', 'revoke'])
})

test('expiry, team membership, current sites, and authority epochs invalidate cached scopes', t => {
  const { book, principal, request, share, read, version, setNow, setTeams, members } = addressBookFixture(t)
  const root = book.change(principal('admin'), request('admin', 'grant', version,
    share('editor', ['read', 'edit', 'reshare'], 200)))
  const edit = request('editor', 'edit', root.editVersion, { alias: 'Cached edit' })
  const cached = read(book, 'editor')
  setNow(199)
  assert.deepEqual(read(book, 'editor'), cached)
  setTeams([{ id: 'other-team', label: 'Other team', memberIds: ['editor', 'reader'] }])
  assert.throws(() => book.change(principal('editor'), edit), hidden)
  setTeams([{ id: 'team', label: 'Team', memberIds: ['editor', 'reader'] }])
  const editor = members.get('editor')
  members.set('editor', { ...editor, sites: ['east'], revision: 'editor-2' })
  assert.throws(() => book.change(principal('editor'), edit), hidden)
  assert.equal(read(book, 'editor'), null)
  members.set('editor', editor)
  setNow(200)
  assert.throws(() => book.change(principal('editor'), edit), hidden)
  const fresh = book.change(principal('admin'), request('admin', 'grant', root.editVersion, share('editor')))
  book.transact(snapshot => { snapshot.authorityEpoch++ })
  assert.throws(() => book.change(principal('editor'), { ...edit, editVersion: fresh.editVersion }), hidden)
  assert.equal(read(book, 'editor'), null)
})

test('generation and device team changes invalidate existing grants and a failed reshare leaves no child', t => {
  const { book, principal, request, share, target, read, version } = addressBookFixture(t)
  const root = book.change(principal('admin'), request('admin', 'grant', version, share('editor')))
  const child = request('editor', 'reshare', root.editVersion, {
    ...share('reader', ['read']), parentId: root.grantId,
  })
  book.db.exec(`CREATE TRIGGER reject_child BEFORE INSERT ON address_book_operation BEGIN
    SELECT RAISE(ABORT, 'receipt blocked');
  END`)
  assert.throws(() => book.change(principal('editor'), child), /receipt blocked/)
  assert.equal(read(book, 'reader'), null)
  assert.equal(read(book, 'editor').editVersion, root.editVersion)
  assert.equal(book.retention.history(principal('admin'), 'admin-1').length, 1)
  book.db.exec('DROP TRIGGER reject_child')
  book.transact(snapshot => { snapshot.devices[0].teamIds = ['other-team'] })
  assert.throws(() => book.change(principal('editor'), child), hidden)
  book.transact(snapshot => {
    snapshot.devices[0].teamIds = ['team']
    snapshot.devices[0].generation++
  })
  assert.throws(() => book.change(principal('editor'), child), hidden)
  assert.equal(read(book, 'editor', { ...target, generation: target.generation + 1 }), null)
})
