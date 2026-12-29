import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, assignBody, changeAudit, device, expectOwners, invalid, otherAdmin, owned,
  ownerFixture, readAudit, review, setOwnerClock, stale, viewer,
} from './tests/relay-owners-fixture.mjs'
import './tests/relay-owners-integrity.mjs'
import './tests/relay-owner-faults.mjs'

test('assignment follows active episodes through growth, restart, recovery and recurrence', t => {
  setOwnerClock(t)
  const fleet = Array.from({ length: 21 }, (_, index) => device(index + 1, 20, index % 2 ? 'b' : 'a'))
  const f = ownerFixture(t, fleet)
  for (const target of fleet.slice(0, 20)) f.report(target, 1)
  const [initial] = f.notices()
  assert.equal(initial.affected, 20)
  const unassigned = expectOwners(f, f.read(initial), initial, 20)
  f.ack(admin, initial)
  const assigned = expectOwners(f, f.post(assignBody(unassigned, admin.id)), initial, 0, owned(admin, 20))
  assert.notEqual(assigned.assignmentRevision, unassigned.assignmentRevision)
  assert.equal(f.notices()[0].unread, 0)
  assert.equal(f.notices(otherAdmin)[0].unread, 20)

  f.report(fleet[20], 1)
  const [group] = f.notices()
  assert.equal(group.affected, 21)
  assert.equal(group.unread, 1)
  assert.notEqual(group.revision, initial.revision)
  const grown = expectOwners(f, f.read(group), group, 1, owned(admin, 20))
  assert.throws(() => f.read(initial), stale)
  assert.throws(() => f.post({ ...assignBody(grown, null), revision: initial.revision }), stale)
  assert.throws(() => f.post({ ...assignBody(grown, null), assignmentRevision: assigned.assignmentRevision }), stale)
  f.restart()
  assert.equal(expectOwners(f, f.read(group), group, 1, owned(admin, 20)).assignmentRevision, grown.assignmentRevision)

  f.at(1)
  f.report(fleet[0], 2, 'ok')
  f.at(30_001)
  f.report(fleet[0], 3, 'ok')
  const [remaining] = f.notices()
  assert.equal(remaining.affected, 20)
  assert.equal(remaining.unread, 1)
  expectOwners(f, f.read(remaining), remaining, 1, owned(admin, 19))

  f.at(30_002)
  f.report(fleet[0], 4)
  const [recurred] = f.notices()
  assert.equal(recurred.affected, 21)
  assert.equal(recurred.unread, 2)
  assert.notEqual(recurred.revision, grown.revision)
  expectOwners(f, f.read(recurred), recurred, 2, owned(admin, 19))
  assert.equal(f.rows(changeAudit).length, 1)
})

test('re-registration starts a fresh unassigned episode', t => {
  setOwnerClock(t)
  const target = device(1)
  const f = ownerFixture(t, [target])
  f.report(target, 1)
  const [original] = f.notices()
  const assigned = f.post(assignBody(f.read(original), otherAdmin.id))
  const replacement = { ...target, generation: 2, fingerprint: device(2).fingerprint }
  f.restart(undefined, [replacement])
  assert.throws(() => f.read(original), stale)
  f.report(replacement, 1)
  const [current] = f.notices()
  assert.notEqual(current.revision, original.revision)
  expectOwners(f, f.read(current), current, 1)
  assert.throws(() => f.post(assignBody(assigned, admin.id)), stale)
})

for (const replacement of [
  [], [{ ...otherAdmin, role: 'viewer', sites: ['a'] }],
  [{ ...otherAdmin, subject: 'replacement-subject' }],
]) {
  test(`departed owner is orphaned after ${replacement[0]?.subject === 'replacement-subject' ? 'ID reuse' : replacement[0] ? 'role loss' : 'removal'}`, t => {
    setOwnerClock(t)
    const f = ownerFixture(t)
    f.report(device(1), 1)
    const [group] = f.notices()
    const assigned = f.post(assignBody(f.read(group), otherAdmin.id))
    f.restart([admin, viewer, ...replacement])
    const orphaned = expectOwners(f, f.read(group), group, 0, [], 1)
    if (replacement[0]?.role === 'admin') {
      expectOwners(f, f.read(group, replacement[0]), group, 0, [], 1, replacement[0])
    }
    assert.throws(() => f.read(group, otherAdmin), { status: 403 })
    assert.equal(f.rows(changeAudit).length, 1)
    const cleared = expectOwners(f, f.post(assignBody(orphaned, null)), group, 1)
    assert.notEqual(cleared.assignmentRevision, assigned.assignmentRevision)
    assert.equal(f.rows(changeAudit).length, 2)
  })
}

test('registry rejects unauthorized callers and invalid targets without auditing successes', t => {
  setOwnerClock(t)
  const foreignAdmin = { ...admin, id: 'foreign-admin', subject: 'foreign-subject' }
  const foreign = ownerFixture(t, [device(2)], 'foreign-org', [foreignAdmin])
  foreign.report(device(2), 1)
  const [foreignGroup] = foreign.notices(foreignAdmin)
  expectOwners(foreign, foreign.read(foreignGroup, foreignAdmin), foreignGroup, 1, [], 0, foreignAdmin)

  const f = ownerFixture(t)
  f.report(device(1), 1)
  const [group] = f.notices()
  const request = assignBody(f.read(group), admin.id)
  for (const [member, status] of [
    [null, 401], [viewer, 403], [{ ...viewer, role: 'admin' }, 403],
    [{ ...admin, subject: 'forged' }, 403], [foreignAdmin, 403],
  ]) {
    assert.throws(() => f.read(group, member), { status })
    assert.throws(() => f.post(request, member), { status })
  }
  assert.throws(() => f.read(foreignGroup), stale)
  for (const ownerId of [viewer.id, foreignAdmin.id, 'missing', '', 'bad id', 'a'.repeat(65), 1]) {
    assert.throws(() => f.post({ ...request, ownerId }), invalid)
  }
  const query = new URLSearchParams(review(group))
  for (const params of [
    '', `${query}&pool=20`, `${query}&revision=${group.revision}`, `${query}&offset=0`,
    ...['0', '020', '+20', '20.0', '65536'].map(pool => new URLSearchParams({ pool, revision: group.revision })),
    ...['short', 'A'.repeat(64)].map(revision => new URLSearchParams({ pool: group.pool, revision })),
  ]) {
    assert.throws(() => f.read(group, admin, new URLSearchParams(params)), invalid)
  }
  for (const body of [null, [], {}, { ...request, extra: true }, { ...request, pool: '20' },
    { ...request, assignmentRevision: 'A'.repeat(64) }, { ...request, revision: 'short' }]) {
    assert.throws(() => f.post(body), invalid)
  }
  assert.equal(f.rows(readAudit).length, 1)
  assert.deepEqual(f.rows(changeAudit), [])
})

test('assignment checks authentication before interpreting the body', t => {
  setOwnerClock(t)
  const f = ownerFixture(t)
  assert.throws(() => f.post(null, null), { status: 401 })
  assert.throws(() => f.post(null, viewer), { status: 403 })
})
