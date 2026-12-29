import assert from 'node:assert/strict'
import test from 'node:test'
import { addressBookFixture, hidden, stale } from './address-book-access.test.mjs'

const east = { siteId: 'east', groupId: 'b'.repeat(64) }
const ungrouped = { siteId: 'east', groupId: null }

function fixture(t) {
  let transform = proof => proof
  let destination = east
  let authorityVersion = 1
  let checks = 0
  let connection
  const state = addressBookFixture(t, lookup => {
    assert.equal(connection.db.isTransaction, true)
    assert.ok(Object.isFrozen(lookup) && Object.isFrozen(lookup.source) && Object.isFrozen(lookup.destination))
    checks++
    return transform({
      ...lookup, destination, version: authorityVersion.toString(16).padStart(64, '0'),
      allowed: true, sourcePolicy: 'west-default', destinationPolicy: 'east-managed',
    })
  })
  connection = state.book
  const admin = state.principal('admin')
  admin.sites = ['west', 'east']
  const command = { action: 'move', target: state.target, editVersion: state.version,
    scopeRevision: admin.revision, destination: east }
  return {
    ...state, admin, command, checks: () => checks,
    preview: (request = command) => connection.retention.previewMove(admin, request),
    commit: (request = command) => connection.retention.change(admin, request),
    history: () => connection.retention.history(admin, admin.revision),
    persisted: () => connection.db.prepare('SELECT body FROM address_book_snapshot').get().body,
    transform: value => { transform = value },
    setDestination: value => { destination = value; authorityVersion++ },
    restart() { connection.close(); connection = state.open() },
  }
}

test('authority must confirm exact source, destination and policy for preview and commit', t => {
  const f = fixture(t)
  const before = f.persisted()
  const confirmed = { ...f.command, previewToken: f.preview().previewToken }
  for (const alter of [
    () => null, async proof => proof,
    proof => ({ ...proof, organizationId: 'foreign' }),
    proof => ({ ...proof, authorityEpoch: 2 }),
    proof => ({ ...proof, source: { ...proof.source, generation: 2 } }),
    proof => ({ ...proof, source: { ...proof.source, scopeEpoch: 2 } }),
    proof => ({ ...proof, source: { ...proof.source, siteId: 'east' } }),
    proof => ({ ...proof, source: { ...proof.source, groupId: east.groupId } }),
    proof => ({ ...proof, destination: { ...east, siteId: 'west' } }),
    proof => ({ ...proof, destination: ungrouped }),
    proof => ({ ...proof, version: undefined }),
    proof => ({ ...proof, allowed: false }),
  ]) {
    f.transform(alter)
    assert.throws(() => f.preview(), hidden)
    assert.throws(() => f.commit(confirmed), hidden)
    assert.equal(f.persisted(), before)
    assert.deepEqual(f.history(), [])
  }
  f.transform(proof => proof)
  assert.throws(() => f.preview({ ...f.command, destination: { siteId: 'east' } }), { status: 400 })
  assert.throws(() => f.preview({ ...f.command, destination: ungrouped }), hidden)
  assert.throws(() => f.preview({ ...f.command, target: { ...f.target, generation: 2 } }), stale)
})

test('changes to policy, proof and current scope prevent stale confirmation', t => {
  const f = fixture(t)
  const share = f.request('admin', 'grant', f.version, f.share('editor'))
  const granted = f.book.change(f.admin, share)
  f.command.editVersion = granted.editVersion
  const before = f.persisted()
  const info = f.preview()
  assert.deepEqual(info.policy, { before: 'west-default', after: 'east-managed' })
  assert.deepEqual(info.accessImpact, {
    retiredGrantCount: 1, detachedTeamCount: 1, grantsCreated: 0, priorShortcutsInvalidated: true,
  })
  const confirmed = { ...f.command, previewToken: info.previewToken }
  assert.throws(() => f.commit(), stale)
  f.transform(proof => ({ ...proof, destinationPolicy: 'east-updated' }))
  assert.throws(() => f.commit(confirmed), stale)
  f.transform(proof => proof)
  f.setDestination(ungrouped)
  assert.throws(() => f.commit(confirmed), hidden)
  f.setDestination(east)
  assert.throws(() => f.commit(confirmed), stale)
  const fresh = { ...f.command, previewToken: f.preview().previewToken }
  f.transform(proof => { f.admin.sites = ['west']; return proof })
  assert.throws(() => f.commit(fresh), hidden)
  const checked = f.checks()
  assert.throws(() => f.preview(), hidden)
  assert.equal(f.checks(), checked)
  assert.equal(f.persisted(), before)
  assert.equal(f.read(f.book, 'editor').alias, 'Original')
  assert.deepEqual(f.history().map(event => event.action), ['grant'])
})

test('ungrouped move needs a fresh preview after restart and preserves scoped history', t => {
  const f = fixture(t)
  f.setDestination(ungrouped)
  f.command.destination = ungrouped
  const before = f.persisted()
  const previous = { ...f.command, previewToken: f.preview().previewToken }
  f.restart()
  assert.throws(() => f.commit(previous), stale)
  assert.equal(f.persisted(), before)
  assert.deepEqual(f.history(), [])
  const committed = f.commit({ ...f.command, previewToken: f.preview().previewToken })
  const [row] = JSON.parse(f.persisted()).devices
  assert.equal(row.groupId, null)
  assert.equal(row.siteId, 'east')
  assert.equal(row.scopeEpoch, committed.scopeEpoch)
  assert.deepEqual(row.teamIds, [])
  f.restart()
  assert.deepEqual(f.history().map(event => [event.previousSite, event.siteId]), [['west', 'east']])
  assert.equal(JSON.parse(f.persisted()).devices[0].editVersion, committed.editVersion)
  f.admin.sites = ['east']
  assert.deepEqual(f.history(), [])
})

test('grant changes after preview prevent confirmation even with the same row version', t => {
  const f = fixture(t)
  const granted = f.book.change(f.admin, f.request('admin', 'grant', f.version, f.share('editor')))
  f.command.editVersion = granted.editVersion
  const confirmed = { ...f.command, previewToken: f.preview().previewToken }
  f.book.transact(snapshot => { snapshot.grants = [] })
  const before = f.persisted()
  assert.throws(() => f.commit(confirmed), stale)
  assert.equal(f.persisted(), before)
  assert.deepEqual(f.history().map(event => event.action), ['grant'])
})
