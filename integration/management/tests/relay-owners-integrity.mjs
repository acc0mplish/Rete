import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, assignBody, changeAudit, device, expectOwners, otherAdmin, owned,
  ownerFixture, readAudit, setOwnerClock, stale, unavailable,
} from './relay-owners-fixture.mjs'

for (const [first, second] of [[admin, otherAdmin], [otherAdmin, admin]]) {
  test(`same revision gives first writer ${first.id} the assignment, with ABA protection`, t => {
    setOwnerClock(t)
    const f = ownerFixture(t)
    f.report(device(1), 1)
    const [group] = f.notices()
    const initial = expectOwners(f, f.read(group, first), group, 1, [], 0, first)
    const sameRevision = expectOwners(f, f.read(group, second), group, 1, [], 0, second)
    assert.equal(sameRevision.assignmentRevision, initial.assignmentRevision)
    const firstRequest = assignBody(initial, first.id)
    const secondRequest = assignBody(sameRevision, second.id)

    const a = expectOwners(f, f.post(firstRequest, first), group, 0, owned(first, 1), 0, first)
    assert.notEqual(a.assignmentRevision, initial.assignmentRevision)
    assert.throws(() => f.post(secondRequest, second), stale)
    assert.equal(f.rows(changeAudit).length, 1)
    const beforeNoop = f.snapshot()
    assert.deepEqual(f.post(assignBody(a, first.id), first), a)
    assert.deepEqual(f.snapshot(), beforeNoop)

    const b = expectOwners(f, f.post(assignBody(a, second.id), second), group, 0, owned(second, 1), 0, second)
    assert.notEqual(b.assignmentRevision, a.assignmentRevision)
    assert.throws(() => f.post(assignBody(a, first.id), first), stale)
    const aAgain = expectOwners(f, f.post(assignBody(b, first.id), first), group, 0, owned(first, 1), 0, first)
    assert.notEqual(aAgain.assignmentRevision, a.assignmentRevision)
    assert.throws(() => f.post(secondRequest, second), stale)
    assert.throws(() => f.post(assignBody(a, second.id), second), stale)

    const cleared = expectOwners(f, f.post(assignBody(aAgain, null), first), group, 1, [], 0, first)
    assert.notEqual(cleared.assignmentRevision, initial.assignmentRevision)
    assert.notEqual(cleared.assignmentRevision, aAgain.assignmentRevision)
    assert.throws(() => f.post(firstRequest, first), stale)
    assert.deepEqual(f.post(assignBody(cleared, null), first), cleared)
    assert.deepEqual(f.rows(changeAudit).map(row => [row.organization_id, row.pool]),
      Array.from({ length: 4 }, () => ['org', group.pool]))
    assert.deepEqual(f.rows(readAudit).map(row => [row.organization_id, row.pool]),
      [['org', group.pool], ['org', group.pool]])

    const history = f.snapshot()
    f.restart()
    const resumed = expectOwners(f, f.read(group, first), group, 1, [], 0, first)
    assert.equal(resumed.assignmentRevision, cleared.assignmentRevision)
    assert.deepEqual(f.snapshot().slice(0, 2), history.slice(0, 2))
    assert.equal(f.rows(readAudit).length, 3)
  })
}

for (const table of [readAudit, changeAudit]) {
  for (const action of ['IGNORE', "ABORT, 'fixture audit write refused'"]) {
    test(`owner audit ${action} in ${table} fails without a partial write`, t => {
      setOwnerClock(t)
      const f = ownerFixture(t)
      f.report(device(1), 1)
      const [group] = f.notices()
      const initial = f.read(group)
      const request = assignBody(initial, otherAdmin.id)
      const before = f.snapshot()
      f.db.exec(`CREATE TRIGGER owner_audit_fault BEFORE INSERT ON ${table}
        BEGIN SELECT RAISE(${action}); END`)
      assert.throws(() => table === readAudit ? f.read(group) : f.post(request), unavailable)
      assert.deepEqual(f.snapshot(), before)
      f.db.exec('DROP TRIGGER owner_audit_fault')
      expectOwners(f, f.post(request), group, 0, owned(otherAdmin, 1))
      assert.equal(f.rows(changeAudit).length, 1)
    })
  }
}
