import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'other' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['s1'] }
const asset = (id, site = 's1') => ({ id, site, name: `Planned ${id}` })
const blocked = { reason: 'network', retry: 'blocked' }
const expired = { status: 400, code: 'cursor-expired' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t, plannedAssets, enrollmentCandidates = []) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-onboarding-exceptions-'))
  const db = join(directory, 'registry.sqlite')
  const handles = []
  let sql
  t.after(() => {
    sql?.close()
    for (const handle of handles.reverse()) handle.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(overrides = {}) {
    const registry = createRegistry({
      db,
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'North' }, { id: 's2', label: 'South' }],
      devices: [{ id: 'pc-live', name: 'Registered', site: 's2', generation: 1, fingerprint: 'f'.repeat(64) }],
      collectionOutages: [{ site: 's2', lastConfirmedAt: null }],
      members: [admin, other, viewer],
      plannedAssets,
      enrollmentCandidates,
      ...overrides,
    })
    handles.push(registry)
    return registry
  }
  const registry = open()
  sql = new DatabaseSync(db)
  const audit = () => sql.prepare('SELECT * FROM enrollment_exception_queue_audit ORDER BY rowid').all()
  return { registry, open, sql, audit }
}

function read(registry, exception = 'all', filters = {}, member = admin) {
  const params = new URLSearchParams({ stage: 'planned', collection: 'all', ...filters })
  if (exception !== null) params.set('exception', exception)
  return registry.onboarding(member, params)
}

function save(registry, id, values = blocked, member = admin) {
  const { revision } = registry.enrollmentException(member, id)
  return registry.enrollmentException(member, id, { revision, ...values })
}

test('exception filters intersect search, site, collection and review with exact public projections', t => {
  const rows = ['blocked', 'none', 'ready', 'scheduled', 'missing']
    .map(suffix => asset(`pc-${suffix}`, 's2'))
  const assets = [...rows, asset('pc-north'), asset('unrelated', 's2')]
  const candidates = assets.filter(({ id }) => id !== 'pc-missing')
    .map(({ id }, index) => ({ id, spkiSha256: String(index + 1).repeat(64) }))
  const { registry, audit } = fixture(t, assets, candidates)
  const ready = { reason: 'installation', retry: 'ready' }
  const scheduled = { reason: 'network', retry: 'scheduled' }
  save(registry, 'pc-blocked')
  save(registry, 'pc-ready', ready, other)
  save(registry, 'pc-scheduled', scheduled)
  save(registry, 'pc-missing')
  save(registry, 'pc-north')
  save(registry, 'unrelated')

  const filters = { q: 'PC-', site: 's2', collection: 'outage', review: 'pending' }
  const legacy = read(registry, null, filters)
  assert.equal(legacy.total, 4)
  assert.deepEqual(legacy.counts, {
    planned: { outage: 5, unflagged: 0 },
    awaiting: { outage: 1, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  })
  assert.equal(Object.hasOwn(legacy, 'exceptionCounts'), false)
  assert.ok(legacy.items.every(item => !Object.hasOwn(item, 'exception')))
  assert.deepEqual(audit(), [])
  const expected = {
    ...legacy,
    exceptionCounts: { none: 1, blocked: 1, ready: 1, scheduled: 1, mine: 2 },
    items: legacy.items.map((item, index) => ({
      ...item,
      exception: [
        { ...blocked, ownerId: admin.id, mine: true },
        null,
        { ...ready, ownerId: other.id, mine: false },
        { ...scheduled, ownerId: admin.id, mine: true },
      ][index],
    })),
  }
  assert.deepEqual(legacy.items.map(({ id }) => id), rows.slice(0, 4).map(({ id }) => id))
  assert.deepEqual(read(registry, 'all', filters), expected)
  for (const [filter, indexes] of [
    ['none', [1]], ['blocked', [0]], ['ready', [2]], ['scheduled', [3]], ['mine', [0, 3]],
  ]) {
    assert.deepEqual(read(registry, filter, filters), {
      ...expected, total: indexes.length, items: indexes.map(index => expected.items[index]),
    })
  }
  const empty = read(registry, 'all', { ...filters, collection: 'unflagged' })
  assert.deepEqual(empty, {
    ...expected, total: 0, items: [],
    exceptionCounts: { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 },
  })
  assert.deepEqual(audit().map(({ actor, recorded_at, filter, matched_count, returned_count }) => {
    assert.equal(new Date(recorded_at).toISOString(), recorded_at)
    return [actor, filter, matched_count, returned_count]
  }), [
    ['all', 4], ['none', 1], ['blocked', 1], ['ready', 1], ['scheduled', 1], ['mine', 2], ['all', 0],
  ].map(([filter, count]) => [actorHash(admin), filter, count, count]))
})

test('20+1 queue binds filters and off-page revisions including identical resaves and takeover', t => {
  const assets = Array.from({ length: 22 }, (_, index) => asset(`pc-${String(index).padStart(2, '0')}`))
  const { registry, open, audit } = fixture(t, assets)
  const competing = open()
  for (const { id } of assets.slice(0, 21)) save(registry, id)
  const last = assets[20].id
  const excluded = assets[21].id
  const first = read(registry, 'mine')
  const cursor = first.nextCursor
  assert.ok(cursor)
  assert.equal(first.total, 21)
  assert.deepEqual(first.exceptionCounts, { none: 1, blocked: 21, ready: 0, scheduled: 0, mine: 21 })
  assert.deepEqual(first.items.map(({ id }) => id), assets.slice(0, 20).map(({ id }) => id))
  const next = read(registry, 'mine', { cursor })
  assert.deepEqual(next, {
    ...first, items: [{ id: last, name: assets[20].name, siteId: 's1', generation: null,
      stage: 'planned', collectionOutage: false, exception: { ...blocked, ownerId: admin.id, mine: true } }],
    nextCursor: null,
  })
  assert.throws(() => read(registry, 'blocked', { cursor }), expired)
  assert.throws(() => read(registry, 'mine', { cursor }, other), expired)
  assert.throws(() => read(registry, null, { cursor }), expired)

  const before = registry.enrollmentException(admin, last)
  const resaved = save(competing, last)
  assert.notEqual(resaved.revision, before.revision)
  assert.throws(() => read(registry, 'mine', { cursor }), expired)
  const refreshed = read(registry, 'mine')
  assert.deepEqual(refreshed.items, first.items)
  assert.throws(() => registry.enrollmentException(admin, last, { revision: before.revision, ...blocked }),
    { status: 409, code: 'stale-enrollment-exception' })

  save(competing, excluded, { reason: 'network', retry: 'scheduled' }, other)
  assert.throws(() => read(registry, 'mine', { cursor: refreshed.nextCursor }), expired)
  const beforeTakeover = read(registry, 'mine')
  save(competing, last, blocked, other)
  assert.throws(() => read(registry, 'mine', { cursor: beforeTakeover.nextCursor }), expired)
  const remaining = read(registry, 'mine')
  assert.equal(remaining.total, 20)
  assert.equal(remaining.nextCursor, null)
  const newOwner = read(registry, 'mine', {}, other)
  assert.deepEqual(newOwner.items.map(({ id, exception }) => [id, exception]), [
    [last, { ...blocked, ownerId: other.id, mine: true }],
    [excluded, { reason: 'network', retry: 'scheduled', ownerId: other.id, mine: true }],
  ])
  assert.deepEqual(audit().map(({ actor, filter, matched_count, returned_count }) =>
    [actor, filter, matched_count, returned_count]), [
    [actorHash(admin), 'mine', 21, 20],
    [actorHash(admin), 'mine', 21, 1],
    [actorHash(admin), 'mine', 21, 20],
    [actorHash(admin), 'mine', 21, 20],
    [actorHash(admin), 'mine', 20, 20],
    [actorHash(other), 'mine', 2, 2],
  ])
})

test('current administrator identity and planned binding are checked through old handles', t => {
  const planned = asset('pc-planned')
  const { registry, open, audit } = fixture(t, [planned])
  for (const [member, error] of [
    [null, { status: 401, code: 'unauthenticated' }],
    [{ ...viewer, role: 'admin' }, { status: 403, code: 'forbidden' }],
    [{ ...admin, subject: other.subject }, { status: 403, code: 'no-membership' }],
  ]) {
    assert.throws(() => read(registry, 'all', {}, member), error)
  }
  for (const member of [admin, viewer]) {
    const session = registry.me(member)
    for (const key of ['enrollmentExceptionSupported', 'onboardingExceptionSupported']) {
      assert.equal(Object.hasOwn(session, key), member === admin)
      if (member === admin) assert.equal(session[key], true)
    }
  }
  save(registry, planned.id)
  const replacement = { ...admin, subject: 'replacement' }
  const updated = open({ members: [replacement, other, viewer] })
  assert.throws(() => read(registry), { status: 403, code: 'forbidden' })
  assert.equal(Object.hasOwn(registry.me(admin), 'onboardingExceptionSupported'), false)
  assert.deepEqual(read(updated, 'mine', {}, replacement).exceptionCounts,
    { none: 1, blocked: 0, ready: 0, scheduled: 0, mine: 0 })

  const rebound = open({ plannedAssets: [asset(planned.id, 's2')], members: [replacement, other, viewer] })
  assert.throws(() => read(updated, 'all', {}, replacement), { status: 409, code: 'stale-enrollment-exception' })
  const page = read(rebound, 'all', {}, replacement)
  assert.deepEqual(page.items.map(({ id, siteId, exception }) => [id, siteId, exception]),
    [[planned.id, 's2', null]])
  const noAssets = open({ plannedAssets: [], members: [replacement, other, viewer] })
  assert.equal(Object.hasOwn(noAssets.me(replacement), 'onboardingExceptionSupported'), false)
  assert.deepEqual(audit().map(({ actor }) => actor), [actorHash(replacement), actorHash(replacement)])
})

test('audit failure rolls back queue reads and keeps legacy reads independent', t => {
  const planned = asset('pc-planned')
  const { registry, sql, audit } = fixture(t, [planned])
  save(registry, planned.id)
  assert.equal(sql.prepare("SELECT strict FROM pragma_table_list WHERE name = 'enrollment_exception_queue_audit'")
    .get().strict, 1)
  const before = read(registry)
  const entries = audit()
  const state = () => sql.prepare('SELECT * FROM enrollment_exception').all()
  const saved = state()
  sql.exec(`
    CREATE TRIGGER fail_queue_audit AFTER INSERT ON enrollment_exception_queue_audit
    BEGIN SELECT RAISE(FAIL, 'synthetic audit failure'); END;
  `)
  assert.throws(() => read(registry), error =>
    error.status === 503 || /synthetic audit failure/.test(error.message))
  assert.deepEqual(audit(), entries)
  assert.deepEqual(state(), saved)
  assert.deepEqual(read(registry, null).items, before.items.map(({ exception, ...item }) => item))
  assert.deepEqual(audit(), entries)
  sql.exec(`
    DROP TRIGGER fail_queue_audit;
    CREATE TRIGGER ignore_queue_audit BEFORE INSERT ON enrollment_exception_queue_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => read(registry), unavailable)
  assert.deepEqual(audit(), entries)
  sql.exec('DROP TRIGGER ignore_queue_audit')
  assert.deepEqual(read(registry), before)
  assert.equal(audit().length, entries.length + 1)

  sql.exec(`
    PRAGMA ignore_check_constraints = ON;
    UPDATE enrollment_exception SET reason = 'invalid' WHERE id = 'pc-planned';
  `)
  assert.throws(() => read(registry, 'none'), unavailable)
  assert.equal(read(registry, null).total, 1)
  assert.equal(audit().length, entries.length + 1)
})

test('a competing SQLite write prevents an unaudited queue response', t => {
  const planned = asset('pc-planned')
  const { registry, sql, audit } = fixture(t, [planned])
  save(registry, planned.id)
  const before = read(registry)
  const entries = audit()
  sql.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => read(registry), error =>
      error.status === 503 || error.errcode === 5)
    assert.deepEqual(audit(), entries)
  } finally {
    sql.exec('ROLLBACK')
  }
  assert.deepEqual(read(registry), before)
  assert.equal(audit().length, entries.length + 1)
})

test('reason filters count configured assets before applying the exception filter', t => {
  const cases = [
    ['identity', 'blocked', admin],
    ['approval', 'ready', other],
    ['network', 'blocked', admin],
    ['installation', 'scheduled', other],
    ['other', 'ready', admin],
  ]
  const assets = [
    ...cases.map(([reason]) => asset(`pc-${reason}`, 's2')),
    asset('pc-network-ready', 's2'),
    asset('pc-unset', 's2'),
    asset('pc-unreviewed', 's2'),
    asset('pc-north'),
    asset('unrelated', 's2'),
  ]
  const candidates = assets.filter(({ id }) => id !== 'pc-unreviewed')
    .map(({ id }, index) => ({ id, spkiSha256: (index + 1).toString(16).padStart(64, '0') }))
  const { registry, audit } = fixture(t, assets, candidates)
  for (const [reason, retry, owner] of cases) save(registry, `pc-${reason}`, { reason, retry }, owner)
  save(registry, 'pc-network-ready', { reason: 'network', retry: 'ready' }, other)
  for (const id of ['pc-unreviewed', 'pc-north', 'unrelated']) save(registry, id)

  const filters = { q: 'PC-', collection: 'outage', review: 'pending' }
  const legacy = read(registry, null, filters)
  assert.equal(legacy.total, 7)
  assert.equal(Object.hasOwn(legacy, 'reason'), false)
  assert.ok(legacy.items.some(({ id }) => id === 'pc-unset'))

  for (const [reason, retry, owner] of cases) {
    const option = { ...filters, reason }
    const page = read(registry, 'all', option)
    const network = reason === 'network'
    assert.equal(page.reason, reason)
    assert.deepEqual(page.counts, legacy.counts)
    assert.equal(page.total, network ? 2 : 1)
    assert.equal(page.nextCursor, null)
    assert.deepEqual(page.exceptionCounts, {
      none: 0, blocked: Number(retry === 'blocked'),
      ready: Number(retry === 'ready' || network),
      scheduled: Number(retry === 'scheduled'), mine: Number(owner === admin),
    })
    const expected = [{
      ...legacy.items.find(({ id }) => id === `pc-${reason}`),
      exception: { reason, retry, ownerId: owner.id, mine: owner === admin },
    }]
    if (network) expected.push({
      ...legacy.items.find(({ id }) => id === 'pc-network-ready'),
      exception: { reason, retry: 'ready', ownerId: other.id, mine: false },
    })
    assert.deepEqual(page.items, expected)
    assert.deepEqual(read(registry, retry, option), { ...page, total: 1, items: expected.slice(0, 1) })
    const mine = owner === admin ? expected.slice(0, 1) : []
    assert.deepEqual(read(registry, 'mine', option), { ...page, total: mine.length, items: mine })
  }
  const approved = read(registry, 'all', { ...filters, review: 'approved', reason: 'network' })
  assert.equal(approved.total, 0)
  assert.deepEqual(approved.items, [])
  assert.deepEqual(approved.exceptionCounts, { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 })
  const otherPage = read(registry, 'mine', { ...filters, reason: 'network' }, other)
  assert.deepEqual(otherPage.items.map(({ id }) => id), ['pc-network-ready'])
  assert.deepEqual(audit().map(({ actor, filter, matched_count, returned_count }) =>
    [actor, filter, matched_count, returned_count]), [
    ...cases.flatMap(([reason, retry, owner]) => [
      ['all', reason === 'network' ? 2 : 1], [retry, 1], ['mine', Number(owner === admin)],
    ]).map(([filter, count]) => [actorHash(admin), filter, count, count]),
    [actorHash(admin), 'all', 0, 0],
    [actorHash(other), 'mine', 1, 1],
  ])
})

test('reason rejects invalid combinations and unauthorized readers without writing audit rows', t => {
  const { registry, audit } = fixture(t, [asset('pc-planned')])
  const invalid = { status: 400, code: 'invalid-query' }
  for (const query of [
    'stage=planned&collection=all&reason=network',
    'stage=planned&exception=all&reason=network',
    'collection=all&exception=all&reason=network',
    'stage=awaiting&collection=all&exception=all&reason=network',
    'stage=planned&collection=all&exception=none&reason=network',
    'stage=planned&collection=all&exception=all&reason=network&age=all',
  ]) {
    assert.throws(() => registry.onboarding(admin, new URLSearchParams(query)), invalid, query)
  }
  for (const reason of ['', ' ', 'Network', 'unknown']) {
    assert.throws(() => read(registry, 'all', { reason }), invalid)
  }
  const duplicate = new URLSearchParams('stage=planned&collection=all&exception=all&reason=network&reason=network')
  assert.throws(() => registry.onboarding(admin, duplicate), invalid)

  for (const [member, error] of [
    [null, { status: 401, code: 'unauthenticated' }],
    [viewer, { status: 403, code: 'forbidden' }],
    [{ ...viewer, role: 'admin' }, { status: 403, code: 'forbidden' }],
    [{ ...admin, subject: other.subject }, { status: 403, code: 'no-membership' }],
  ]) {
    assert.throws(() => read(registry, 'all', { reason: 'network' }, member), error)
  }
  assert.deepEqual(audit(), [])
})

test('reason binds 20+1 cursors even when removing it leaves the same results', t => {
  const assets = Array.from({ length: 22 }, (_, index) => asset(`pc-${String(index).padStart(2, '0')}`))
  const { registry, sql, audit } = fixture(t, assets)
  for (const { id } of assets.slice(0, 21)) save(registry, id)
  const reason = 'network'
  const first = read(registry, 'blocked', { reason })
  const cursor = first.nextCursor
  assert.ok(cursor)
  assert.equal(first.reason, reason)
  assert.equal(first.total, 21)
  assert.deepEqual(first.exceptionCounts, { none: 0, blocked: 21, ready: 0, scheduled: 0, mine: 21 })
  assert.deepEqual(first.items.map(({ id }) => id), assets.slice(0, 20).map(({ id }) => id))
  const next = read(registry, 'blocked', { reason, cursor })
  assert.deepEqual(next, {
    ...first,
    items: [{ ...first.items[0], id: assets[20].id, name: assets[20].name }],
    nextCursor: null,
  })
  const unfiltered = read(registry, 'blocked')
  assert.equal(unfiltered.total, first.total)
  assert.deepEqual(unfiltered.items, first.items)
  assert.throws(() => read(registry, 'blocked', { cursor }), expired)
  assert.throws(() => read(registry, 'blocked', { reason: 'identity', cursor }), expired)
  assert.throws(() => read(registry, 'blocked', { reason, cursor: unfiltered.nextCursor }), expired)
  assert.throws(() => read(registry, 'blocked', { reason, cursor }, other), expired)

  sql.exec(`
    CREATE TRIGGER ignore_reason_queue_audit BEFORE INSERT ON enrollment_exception_queue_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => read(registry, 'blocked', { reason, cursor }), unavailable)
  assert.deepEqual(audit().map(({ actor, filter, matched_count, returned_count }) =>
    [actor, filter, matched_count, returned_count]), [
    [actorHash(admin), 'blocked', 21, 20],
    [actorHash(admin), 'blocked', 21, 1],
    [actorHash(admin), 'blocked', 21, 20],
  ])
})

test('ownership scopes reason counts before retry filtering and follows the current reader', t => {
  const { registry, audit } = fixture(t, ['blocked', 'ready', 'scheduled', 'identity', 'unset'].map(id => asset(`pc-${id}`)))
  save(registry, 'pc-blocked')
  save(registry, 'pc-ready', { reason: 'network', retry: 'ready' })
  save(registry, 'pc-scheduled', { reason: 'network', retry: 'scheduled' }, other)
  save(registry, 'pc-identity', { reason: 'identity', retry: 'blocked' }, other)

  const legacy = read(registry, 'all')
  assert.equal(Object.hasOwn(legacy, 'ownership'), false)
  assert.equal(legacy.exceptionCounts.none, 1)
  const mine = read(registry, 'blocked', { reason: 'network', ownership: 'mine' })
  assert.deepEqual(mine, {
    ...legacy, reason: 'network', ownership: 'mine', total: 1,
    items: [legacy.items.find(({ id }) => id === 'pc-blocked')],
    exceptionCounts: { none: 0, blocked: 1, ready: 1, scheduled: 0, mine: 2 },
  })
  const others = read(registry, 'all', { reason: 'network', ownership: 'others' })
  assert.deepEqual(others, {
    ...legacy, reason: 'network', ownership: 'others', total: 1,
    items: [legacy.items.find(({ id }) => id === 'pc-scheduled')],
    exceptionCounts: { none: 0, blocked: 0, ready: 0, scheduled: 1, mine: 0 },
  })
  const otherMine = read(registry, 'scheduled', { reason: 'network', ownership: 'mine' }, other)
  assert.notEqual(otherMine.scopeRevision, others.scopeRevision)
  assert.deepEqual(otherMine, {
    ...others, scopeRevision: otherMine.scopeRevision, ownership: 'mine',
    exceptionCounts: { ...others.exceptionCounts, mine: 1 },
    items: [{ ...others.items[0], exception: { ...others.items[0].exception, mine: true } }],
  })
  assert.deepEqual(read(registry, 'ready', { reason: 'network', ownership: 'others' }), {
    ...others, items: [], total: 0,
  })
  assert.deepEqual(audit().map(({ actor, filter, matched_count, returned_count }) =>
    [actor, filter, matched_count, returned_count]), [
    [actorHash(admin), 'all', 5, 5],
    [actorHash(admin), 'blocked', 1, 1],
    [actorHash(admin), 'all', 1, 1],
    [actorHash(other), 'scheduled', 1, 1],
    [actorHash(admin), 'ready', 0, 0],
  ])
})

test('ownership rejects invalid queries and unauthorized readers without audit rows', t => {
  const { registry, audit } = fixture(t, [asset('pc-planned')])
  const invalid = { status: 400, code: 'invalid-query' }
  for (const query of [
    'stage=planned&collection=all',
    'stage=planned&exception=all',
    'collection=all&exception=all',
    'stage=awaiting&collection=all&exception=all',
    'stage=planned&collection=all&exception=mine',
    'stage=planned&collection=all&exception=none',
    'stage=planned&collection=all&exception=all&ownership=mine',
  ]) {
    assert.throws(() => registry.onboarding(admin, new URLSearchParams(`${query}&ownership=mine`)), invalid, query)
  }
  for (const ownership of ['', ' ', 'Mine', 'unknown']) {
    assert.throws(() => read(registry, 'all', { ownership }), invalid)
  }
  for (const [member, error] of [
    [null, { status: 401, code: 'unauthenticated' }],
    [viewer, { status: 403, code: 'forbidden' }],
    [{ ...viewer, role: 'admin' }, { status: 403, code: 'forbidden' }],
    [{ ...admin, subject: other.subject }, { status: 403, code: 'no-membership' }],
  ]) {
    assert.throws(() => read(registry, 'all', { ownership: 'mine' }, member), error)
  }
  assert.deepEqual(audit(), [])
})

test('ownership binds cursors even when dropping it leaves the same results', t => {
  const assets = Array.from({ length: 21 }, (_, index) => asset(`pc-${String(index).padStart(2, '0')}`))
  const { registry, sql, audit } = fixture(t, assets)
  for (const { id } of assets) save(registry, id)
  const filters = { reason: 'network', ownership: 'mine' }
  const first = read(registry, 'blocked', filters)
  const cursor = first.nextCursor
  assert.ok(cursor)
  const unfiltered = read(registry, 'blocked', { reason: filters.reason })
  assert.deepEqual(unfiltered.items, first.items)
  assert.deepEqual(unfiltered.exceptionCounts, first.exceptionCounts)
  assert.equal(unfiltered.total, first.total)
  assert.ok(unfiltered.nextCursor)
  assert.throws(() => read(registry, 'blocked', { reason: filters.reason, cursor }), expired)
  assert.throws(() => read(registry, 'blocked', { ...filters, cursor: unfiltered.nextCursor }), expired)
  assert.throws(() => read(registry, 'blocked', { ...filters, ownership: 'others', cursor }), expired)
  assert.throws(() => read(registry, 'blocked', { ...filters, cursor }, other), expired)
  const next = read(registry, 'blocked', { ...filters, cursor })
  assert.deepEqual(next, {
    ...first,
    items: [{ ...first.items[0], id: assets[20].id, name: assets[20].name }],
    nextCursor: null,
  })

  sql.exec(`
    CREATE TRIGGER ignore_ownership_queue_audit BEFORE INSERT ON enrollment_exception_queue_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => read(registry, 'blocked', { ...filters, cursor }), unavailable)
  assert.deepEqual(audit().map(({ actor, filter, matched_count, returned_count }) =>
    [actor, filter, matched_count, returned_count]), [
    [actorHash(admin), 'blocked', 21, 20],
    [actorHash(admin), 'blocked', 21, 20],
    [actorHash(admin), 'blocked', 21, 1],
  ])
  sql.exec('DROP TRIGGER ignore_ownership_queue_audit')

  const state = () => sql.prepare('SELECT * FROM enrollment_exception ORDER BY id').all()
  const saved = state()
  for (const [fault, statement] of [
    ['deletion', 'DELETE FROM enrollment_exception_queue_audit WHERE rowid = NEW.rowid'],
    ['mutation', "UPDATE enrollment_exception_queue_audit SET filter = 'ready' WHERE rowid = NEW.rowid"],
    ['side effect', "UPDATE enrollment_exception SET retry = 'ready' WHERE id = 'pc-20'"],
  ]) {
    const entries = audit()
    sql.exec(`
      CREATE TRIGGER alter_ownership_queue_audit AFTER INSERT ON enrollment_exception_queue_audit
      BEGIN ${statement}; END;
    `)
    assert.throws(() => read(registry, 'blocked', { ...filters, cursor }), unavailable, fault)
    assert.deepEqual(audit(), entries, fault)
    assert.deepEqual(state(), saved, fault)

    sql.exec('DROP TRIGGER alter_ownership_queue_audit')
    assert.deepEqual(read(registry, 'blocked', { ...filters, cursor }), next, fault)
    const retried = audit()
    assert.deepEqual(retried.slice(0, -1), entries, fault)
    const { actor, filter, matched_count, returned_count } = retried.at(-1)
    assert.deepEqual([actor, filter, matched_count, returned_count], [actorHash(admin), 'blocked', 21, 1], fault)
  }
})
