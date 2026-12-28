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
