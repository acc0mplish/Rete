import assert from 'node:assert/strict'
import test from 'node:test'
import { canRetireAdministrator, createRecoveryReview } from './organization/recovery.mjs'

const start = 1_800_000_000_000
const denied = { status: 403, code: 'recovery-denied' }

function principal(id, changes = {}) {
  return Object.freeze({
    organizationId: 'org', id, issuer: 'fixture', subject: id, label: id,
    role: 'admin', source: 'local', enabled: true, permissions: Object.freeze(['role.manage']),
    sites: Object.freeze(['site']), groups: Object.freeze(['group']), revision: 'rev-1',
    syncedAt: start, ...changes,
  })
}

function fixture(options = {}) {
  let now = start
  const rows = new Map(['owner', 'reviewer', 'target'].map(id => [id, principal(id)]))
  const audit = []
  const sessions = new Map([...rows.keys()].map(subject => [subject, {
    issuer: 'fixture', subject, mfa: true,
  }]))
  const directory = {
    list: () => [...rows.values()],
    resolve: ({ issuer, subject }) => [...rows.values()].find(row =>
      row.issuer === issuer && row.subject === subject),
  }
  const review = createRecoveryReview({
    directory, clock: () => now, authenticate: ref => sessions.get(ref),
    recordAudit: entry => audit.push(entry), ...options,
  })
  return {
    review, directory, sessions, audit,
    update: (id, changes) => rows.set(id, principal(id, { ...rows.get(id), ...changes })),
    tick: elapsed => { now = start + elapsed },
    request: (target = 'target') => review.request('owner', target, 'synthetic recovery'),
  }
}

test('sole administrator retains access while independent approval is unavailable', () => {
  const f = fixture()
  f.update('reviewer', { role: 'viewer' })
  f.update('target', { role: 'viewer' })
  const original = f.directory.resolve({ issuer: 'fixture', subject: 'owner' })
  const request = f.request('owner')
  assert.throws(() => f.review.approve(request, 'reviewer'), denied)
  assert.equal(canRetireAdministrator(f.directory.list(), 'owner', start), false)
  assert.equal(f.directory.resolve({ issuer: 'fixture', subject: 'owner' }), original)
  assert.deepEqual(f.audit, [])
})

test('committed receipt is immutable, advisory and one-shot', () => {
  const f = fixture()
  const before = f.directory.list()
  const request = f.request()
  assert.throws(() => f.review.approve({ ...request }, 'reviewer'), denied)
  const approved = f.review.approve(request, 'reviewer')
  assert.throws(() => f.review.approve(request, 'reviewer'), denied)
  assert.throws(() => f.review.finish({ ...approved }), denied)
  const receipt = f.review.finish(approved)
  for (const value of [request, approved, receipt, f.audit[0]]) assert.ok(Object.isFrozen(value))
  assert.equal(receipt.advisory, true)
  assert.deepEqual(f.audit, [{
    action: 'recovery-reviewed', organizationId: 'org', targetId: 'target',
    requesterId: 'owner', reviewerId: 'reviewer', checkedAt: start,
  }])
  assert.throws(() => f.review.finish(approved), denied)
  assert.deepEqual(f.directory.list(), before)
})

test('requester can cancel pending and approved reviews', () => {
  const f = fixture()
  const pending = f.request()
  assert.throws(() => f.review.cancel(pending, 'reviewer'), denied)
  f.review.cancel(pending, 'owner')
  assert.throws(() => f.review.approve(pending, 'reviewer'), denied)
  const approved = f.review.approve(f.request(), 'reviewer')
  f.review.cancel(approved, 'owner')
  assert.throws(() => f.review.finish(approved), denied)
  assert.deepEqual(f.audit, [])
})

test('session impersonation, self approval, target approval and promotion are denied', () => {
  const f = fixture()
  assert.throws(() => f.review.request({ ...f.sessions.get('owner'), role: 'admin' }, 'target', 'fixture'), denied)
  f.sessions.set('alias', f.sessions.get('owner'))
  const pending = f.request()
  assert.throws(() => f.review.approve(pending, 'alias'), denied)
  assert.throws(() => f.review.approve(pending, 'target'), denied)
  f.update('reviewer', { role: 'viewer' })
  f.sessions.set('reviewer', { ...f.sessions.get('reviewer'), role: 'admin' })
  assert.throws(() => f.review.request('reviewer', 'reviewer', 'fixture'), denied)
})

test('finish rechecks revocation, MFA, current scope and both explicit lists', () => {
  for (const mutate of [
    f => f.update('target', { enabled: false }),
    f => f.update('owner', { revision: 'replacement' }),
    f => f.update('reviewer', { sites: [] }),
    f => f.update('reviewer', { groups: [] }),
    f => f.sessions.set('reviewer', { ...f.sessions.get('reviewer'), mfa: false }),
  ]) {
    const f = fixture()
    const approved = f.review.approve(f.request(), 'reviewer')
    mutate(f)
    assert.throws(() => f.review.finish(approved), denied)
    assert.deepEqual(f.audit, [])
  }
})

test('sync is bounded to five minutes and review expires at exactly ten minutes', () => {
  const stale = fixture()
  stale.tick(300_000)
  stale.request()
  stale.tick(300_001)
  assert.throws(() => stale.request(), denied)

  for (const elapsed of [599_999, 600_000]) {
    const f = fixture()
    const pending = f.request()
    f.tick(elapsed)
    for (const id of ['owner', 'reviewer', 'target']) f.update(id, { syncedAt: start + elapsed })
    if (elapsed === 599_999) assert.equal(f.review.approve(pending, 'reviewer').approvedAt, start + elapsed)
    else assert.throws(() => f.review.approve(pending, 'reviewer'), denied)
  }

  const backwards = fixture()
  backwards.tick(1)
  const pending = backwards.request()
  backwards.tick(0)
  assert.throws(() => backwards.review.approve(pending, 'reviewer'), denied)
})

test('audit failure, reentrancy and callback scope changes prevent receipts', () => {
  for (const audit of [
    () => false,
    () => { throw new Error('fixture secret') },
    (f, approved) => assert.throws(() => f.review.finish(approved), denied),
    f => f.update('owner', { groups: [] }),
  ]) {
    const f = fixture({ recordAudit: () => audit(f, approved) })
    const approved = f.review.approve(f.request(), 'reviewer')
    assert.throws(() => f.review.finish(approved), denied)
    assert.throws(() => f.review.finish(approved), denied)
  }
})

test('retirement predicate rejects malformed, duplicate and unavailable principals', () => {
  const owner = principal('owner')
  const other = principal('other')
  assert.equal(canRetireAdministrator([owner, other], 'owner', start), true)
  for (const active of [undefined, [owner], [owner, null], [owner, owner],
    [owner, principal('other', { subject: 'owner' })],
    [owner, principal('other', { enabled: false })],
    [owner, principal('other', { organizationId: 'another' })]]) {
    assert.equal(canRetireAdministrator(active, 'owner', start), false)
  }
})

test('retirement needs one effective manager covering the entire target scope', () => {
  const owner = principal('owner', { sites: ['site', 'second'], groups: ['group', 'another'] })
  const scope = { sites: owner.sites, groups: owner.groups }
  const other = changes => principal('other', { ...scope, ...changes })
  assert.equal(canRetireAdministrator([owner, other({})], 'owner', start), true)
  for (const changes of [
    { permissions: [] }, { permissions: ['member.read'] }, { role: 'viewer' },
    { sites: [] }, { groups: [] }, { sites: ['site'] }, { groups: ['group'] },
    { sites: ['outside'] }, { groups: ['outside'] },
  ]) {
    assert.equal(canRetireAdministrator([owner, other(changes)], 'owner', start), false)
    const f = fixture()
    f.update('target', scope)
    f.update('owner', scope)
    f.update('reviewer', { ...scope, ...changes })
    const ticket = f.request()
    assert.throws(() => f.review.approve(ticket, 'reviewer'), denied)
  }
})

test('empty target scope cannot pass recovery or retirement by vacuous coverage', () => {
  for (const changes of [{ sites: [] }, { groups: [] }]) {
    const f = fixture()
    f.update('target', changes)
    assert.throws(() => f.request(), denied)
    assert.equal(canRetireAdministrator(f.directory.list(), 'target', start), false)
  }
})
