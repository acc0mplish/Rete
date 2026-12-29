import assert from 'node:assert/strict'
import test from 'node:test'
import {
  admin, confirmation, detail, device, invalid, iso, noticeFixture, otherAdmin,
  review, stale, start, summary, viewer,
} from './tests/relay-notices-fixture.mjs'
import './tests/relay-notices-integrity.mjs'
import './tests/relay-notice-revision.mjs'

for (const size of [20, 21]) {
  test(`relay notices page ${size} failed devices by binary ID order`, t => {
    const fleet = Array.from({ length: size }, (_, index) => device(index + 1))
    const low = device(90, 1, 'b')
    const high = device(91, 65_535)
    const added = device(99)
    const f = noticeFixture(t, [...fleet, low, high, added])
    for (const target of [...fleet, low, high].reverse()) f.report(target, 1)
    const list = f.read()
    const [first, group, last] = list.items
    for (const entry of list.items) assert.match(entry.revision, /^[a-f0-9]{64}$/)
    assert.deepEqual(list, {
      scopeRevision: f.scope(), asOf: iso(start),
      items: [summary(first, 1), summary(group, size), summary(last, 1)],
    })
    assert.deepEqual(list.items.map(item => item.pool), [1, 20, 65_535])

    const sorted = fleet.toSorted((left, right) => Buffer.compare(Buffer.from(left.id), Buffer.from(right.id)))
    const expectedPage = (offset, unread = size, acknowledged = false) => ({
      scopeRevision: f.scope(), asOf: iso(start), ...review(group), affected: size, unread, offset,
      items: sorted.slice(offset, offset + 20).map(target => detail(target, acknowledged)),
    })
    assert.deepEqual(f.page(admin, group), expectedPage(0))
    if (size === 21) assert.deepEqual(f.page(admin, group, 20), expectedPage(20))
    else assert.throws(() => f.page(admin, group, 20), invalid)

    assert.deepEqual(f.ack(admin, review(group)), confirmation(f, admin, group))
    assert.deepEqual(f.page(admin, group), expectedPage(0, 0, true))
    if (size === 21) assert.deepEqual(f.page(admin, group, 20), expectedPage(20, 0, true))
    assert.deepEqual(f.read().items, [summary(first, 1), summary(group, size, 0), summary(last, 1)])
    if (size === 21) {
      f.report(added, 1)
      const current = f.read().items[1]
      assert.notEqual(current.revision, group.revision)
      assert.deepEqual(f.page(admin, current), {
        ...expectedPage(0, 1, true), ...review(current), affected: 22,
      })
      assert.deepEqual(f.page(admin, current, 20), {
        ...expectedPage(20, 1, true), ...review(current), affected: 22,
        items: [detail(sorted[20], true), detail(added)],
      })
    }
  })
}

test('an old second page conflicts before offset range validation after recovery', t => {
  const fleet = Array.from({ length: 21 }, (_, index) => device(index + 1))
  const f = noticeFixture(t, fleet)
  for (const target of fleet) f.report(target, 1)
  const [old] = f.read().items
  assert.equal(f.page(admin, old, 20).items.length, 1)
  f.at(1)
  f.report(fleet[0], 2, 'ok')
  f.at(30_001)
  f.report(fleet[0], 3, 'ok')
  const [current] = f.read().items
  assert.equal(current.affected, 20)
  assert.notEqual(current.revision, old.revision)
  assert.throws(() => f.page(admin, old, 20), stale)
  assert.throws(() => f.ack(admin, review(old)), stale)
  assert.throws(() => f.page(admin, current, 20), invalid)
})

test('repeat failure, waiting states and restart preserve episode and per-admin confirmation', t => {
  const target = device(1)
  const f = noticeFixture(t, [target])
  f.report(target, 1)
  const [group] = f.read().items
  assert.deepEqual(f.ack(admin, review(group)), confirmation(f, admin, group))
  assert.deepEqual(f.read(otherAdmin).items, [group])
  f.at(1)
  f.report(target, 2)
  const check = (state, asOf) => {
    assert.deepEqual(f.read().items, [summary(group, 1, 0, start + 1)])
    for (const [member, unread] of [[admin, 0], [otherAdmin, 1]]) {
      assert.deepEqual(f.page(member, group), {
        scopeRevision: f.scope(member), asOf: iso(start + asOf), ...review(group),
        affected: 1, unread, offset: 0, items: [detail(target, unread === 0, state, start + 1)],
      })
    }
  }
  check('failed', 1)
  f.at(2)
  f.report(target, 3, 'ok')
  check('confirming', 2)
  f.restart()
  check('confirming', 2)
  f.control(target, 'suspend')
  f.outage(1)
  check('suspended', 2)
  f.control(target, 'resume')
  check('outage', 2)
  f.outage(0)
  f.at(300_002)
  check('unknown', 300_002)
  f.report(target, 4, 'ok')
  f.at(330_002)
  f.report(target, 5, 'ok')
  assert.deepEqual(f.read().items, [])
  assert.throws(() => f.page(admin, group), stale)
  assert.throws(() => f.ack(admin, review(group)), stale)
  f.at(330_003)
  f.report(target, 6)
  const [current] = f.read().items
  assert.notEqual(current.revision, group.revision)
  assert.deepEqual(current, summary(current, 1, 1, start + 330_003))
  assert.deepEqual(f.page(admin, current).items, [detail(target, false, 'failed', start + 330_003)])
})

for (const change of ['replacement', 'site move']) {
  test(`a ${change} cannot inherit an acknowledged relay episode`, t => {
    const target = device(1)
    const f = noticeFixture(t, [target])
    f.report(target, 1)
    const [old] = f.read().items
    f.ack(admin, review(old))
    const next = change === 'replacement'
      ? { ...target, generation: 2, fingerprint: device(2).fingerprint }
      : { ...target, site: 'b' }
    f.restart([next])
    assert.deepEqual(f.read().items, [])
    f.report(next, change === 'replacement' ? 1 : 2)
    const [current] = f.read().items
    assert.notEqual(current.revision, old.revision)
    assert.equal(current.unread, 1)
    assert.deepEqual(f.page(admin, current).items, [detail(next)])
    assert.throws(() => f.page(admin, old), stale)
    assert.throws(() => f.ack(admin, review(old)), stale)
  })
}

test('registry rejects unauthorized actors, malformed requests and formerly visible targets', t => {
  const visible = device(1)
  const removed = device(2, 20, 'b')
  const f = noticeFixture(t, [visible, removed])
  f.report(visible, 1)
  f.report(removed, 1)
  const [old] = f.read().items
  const request = review(old)
  const query = new URLSearchParams({ ...request, offset: 0 })
  for (const [member, status] of [
    [null, 401], [viewer, 403], [{ ...viewer, role: 'admin' }, 403], [{ ...admin, subject: 'forged' }, 403],
  ]) {
    assert.throws(() => f.read(member), { status })
    assert.throws(() => f.read(member, query), { status })
    assert.throws(() => f.ack(member, request), { status })
  }
  const invalidQueries = [
    'siteId=a', `pool=20&revision=${old.revision}`,
    ...['offset=0', 'siteId=a'].map(extra => `${query}&${extra}`),
    ...['-20', '1', '0.5', '9007199254741000'].map(offset => `pool=20&revision=${old.revision}&offset=${offset}`),
    ...['0', '65536', '20.5'].map(pool => `pool=${pool}&revision=${old.revision}&offset=0`),
    ...['short', 'A'.repeat(64), 'z'.repeat(64)].map(revision => `pool=20&revision=${revision}&offset=0`),
  ]
  for (const params of invalidQueries) {
    assert.throws(() => f.read(admin, new URLSearchParams(params)), invalid)
  }
  for (const body of [
    null, [], 'string', {}, { pool: 20 }, { revision: old.revision }, { ...request, offset: 0 },
    ...[0, 65_536, 20.5, '20', null].map(pool => ({ ...request, pool })),
    ...['A'.repeat(64), 'g'.repeat(64), '0'.repeat(63), null].map(revision => ({ ...request, revision })),
  ]) {
    assert.throws(() => f.ack(admin, body), invalid)
  }
  assert.equal(f.rows('relay_notice_read_audit').length, 1)
  assert.deepEqual(f.rows('relay_notice_ack'), [])
  assert.deepEqual(f.rows('relay_notice_ack_audit'), [])
  f.restart([visible], [{ id: 'a', label: 'Site A' }])
  const [current] = f.read().items
  assert.equal(current.affected, 1)
  assert.deepEqual(f.page(admin, current).items, [detail(visible)])
  assert.throws(() => f.page(admin, old), stale)
  assert.throws(() => f.ack(admin, review(old)), stale)
})
