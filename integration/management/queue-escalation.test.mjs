import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const epoch = Date.parse('2026-01-01T00:00:00.000Z')
const timestamp = offset => new Date(epoch + offset).toISOString()
const minute = 60_000
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const other = { ...admin, id: 'other', subject: 'other' }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['a'] }
const sites = ['a', 'b'].map(id => ({ id, label: id.toUpperCase() }))
const devices = ['a', 'a', 'b'].map((site, index) => ({
  id: `pc${index}`, name: `PC ${index}`, site, generation: 1,
  fingerprint: String(index + 1).repeat(64),
}))
const actorHash = ({ issuer, subject, id }) =>
  createHash('sha256').update(JSON.stringify([issuer, subject, id])).digest('hex')
const query = (registry, member = admin, changes = true, escalation = true) =>
  registry.siteReviewQueue(member, new URLSearchParams(), changes, escalation)

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-queue-escalation-'))
  const db = join(directory, 'fleet.sqlite')
  const handles = new Set()
  t.after(() => {
    for (const registry of handles) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function sql(operation) {
    const connection = new DatabaseSync(db)
    try {
      return operation(connection)
    } finally {
      connection.close()
    }
  }
  return {
    open(overrides) {
      const registry = createRegistry({
        db, organization: { id: 'org', label: 'Org' },
        members: [admin, other, viewer], devices, sites, ...overrides,
      })
      handles.add(registry)
      return registry
    },
    close(registry) {
      registry.close()
      handles.delete(registry)
    },
    time: offset => t.mock.timers.setTime(epoch + offset),
    sql,
    snapshot: () => sql(connection => ({
      current: connection.prepare('SELECT * FROM site_review_observation ORDER BY site').all(),
      audit: connection.prepare('SELECT * FROM site_review_escalation_audit ORDER BY site, recorded_at, level').all(),
    })),
  }
}

function expectEscalation(registry, offset, since, level, member = admin) {
  const result = query(registry, member)
  const legacy = registry.siteReviewQueue(member, new URLSearchParams(), true)
  assert.deepEqual(result, {
    ...legacy,
    asOf: timestamp(offset),
    items: legacy.items.map(row => ({ ...row, escalation: { since: timestamp(since), level } })),
  })
  assert.deepEqual(result.items.map(row => row.siteId), ['a', 'b'])
}

test('registry.me advertises queue escalation only to administrators', t => {
  const registry = fixture(t).open()
  assert.equal(registry.me(admin).queueEscalationSupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'queueEscalationSupported'), false)
})

test('shares observing and exact 15/60 minute transitions across administrators and a restart', t => {
  const f = fixture(t)
  let registry = f.open()
  const peer = f.open()
  expectEscalation(registry, 0, 0, 'observing')
  expectEscalation(peer, 0, 0, 'observing', other)
  assert.equal(f.snapshot().audit.length, 2)
  for (let offset = 3 * minute; offset <= 60 * minute; offset += 3 * minute) {
    if (offset === 30 * minute) {
      f.close(registry)
      f.close(peer)
      registry = f.open()
    }
    if (offset === 15 * minute || offset === 60 * minute) {
      f.time(offset - 1)
      expectEscalation(registry, offset - 1, 0, offset === 15 * minute ? 'observing' : 'review')
    }
    f.time(offset)
    const level = offset < 15 * minute ? 'observing' : offset < 60 * minute ? 'review' : 'priority'
    expectEscalation(registry, offset, 0, level, other)
    expectEscalation(registry, offset, 0, level)
  }
  const { current, audit } = f.snapshot()
  assert.equal(audit.length, 6)
  for (const row of current) {
    const history = audit.filter(entry => entry.site === row.site)
    assert.deepEqual(history.map(entry => entry.level), ['observing', 'review', 'priority'])
    assert.deepEqual(history.map(entry => entry.actor_hash), [actorHash(admin), actorHash(other), actorHash(other)])
    assert.deepEqual(history.map(entry => entry.recorded_at), [0, 15 * minute, 60 * minute].map(timestamp))
    assert.match(row.observation_id, /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)
    for (const entry of history) {
      assert.deepEqual([entry.observation_id, entry.basis, entry.since], [row.observation_id, row.basis, row.since])
    }
    assert.equal(row.last_seen, timestamp(60 * minute))
    assert.equal(row.level, 'priority')
  }
  assert.notEqual(current[0].observation_id, current[1].observation_id)
})

test('retains the exact three minute gap, then starts separate observations after a gap and clock reversal', t => {
  const f = fixture(t)
  const registry = f.open()
  expectEscalation(registry, 0, 0, 'observing')
  f.time(3 * minute)
  expectEscalation(registry, 3 * minute, 0, 'observing')
  const gap = 6 * minute + 1
  f.time(gap)
  expectEscalation(registry, gap, gap, 'observing')
  f.time(0)
  expectEscalation(registry, 0, 0, 'observing', other)
  expectEscalation(registry, 0, 0, 'observing')
  for (const site of ['a', 'b']) {
    const entries = f.snapshot().audit.filter(row => row.site === site)
    assert.equal(entries.length, 3)
    assert.equal(new Set(entries.map(row => row.observation_id)).size, 3)
    assert.equal(new Set(entries.map(row => row.basis)).size, 1)
    const sameInstant = entries.filter(row => row.since === timestamp(0))
    assert.deepEqual(new Set(sameInstant.map(row => row.actor_hash)), new Set([actorHash(admin), actorHash(other)]))
  }
})

function report(registry, device) {
  const { id, generation, fingerprint } = device
  registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version: '1.0.0' })
}

test('changes in diagnostic basis reset only that site and acknowledgment or resolution clears current rows', t => {
  const f = fixture(t)
  const registry = f.open()
  expectEscalation(registry, 0, 0, 'observing')
  const initial = f.snapshot()
  f.time(minute)
  report(registry, devices[0])
  const changed = query(registry)
  assert.deepEqual(changed.items.map(({ siteId, escalation }) => [siteId, escalation.since]),
    [['a', timestamp(minute)], ['b', timestamp(0)]])
  const updated = f.snapshot()
  assert.notEqual(updated.current[0].basis, initial.current[0].basis)
  assert.notEqual(updated.current[0].observation_id, initial.current[0].observation_id)
  assert.equal(updated.current[1].observation_id, initial.current[1].observation_id)

  registry.reviewSite(admin, 'a', { action: 'acknowledge', revision: registry.siteReview(admin, 'a').revision })
  report(registry, devices[2])
  const result = query(registry)
  assert.deepEqual(result.items, registry.siteReviewQueue(admin, new URLSearchParams(), true).items
    .map(row => ({ ...row, escalation: null })))
  assert.deepEqual(result.items.map(({ siteId, status }) => [siteId, status]), [['a', 'unclaimed']])
  assert.deepEqual(f.snapshot(), { current: [], audit: updated.audit })
})

test('rejects unauthorized observations and legacy reads never create or refresh records', t => {
  const f = fixture(t)
  const registry = f.open()
  for (const changes of [undefined, true]) {
    const result = registry.siteReviewQueue(admin, new URLSearchParams(), changes)
    assert.deepEqual(result.items.map(row => Object.hasOwn(row, 'escalation')), [false, false])
  }
  assert.throws(() => query(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => query(registry, { ...viewer, role: 'admin' }), { status: 403, code: 'forbidden' })
  assert.throws(() => query(registry, { ...other, subject: 'unknown' }), { status: 403, code: 'no-membership' })
  assert.deepEqual(f.snapshot(), { current: [], audit: [] })

  query(registry)
  const before = f.snapshot()
  f.time(minute)
  registry.siteReviewQueue(admin, new URLSearchParams())
  registry.siteReviewQueue(admin, new URLSearchParams(), true, false)
  assert.deepEqual(f.snapshot(), before)
})

test('obsolete administrator handles cannot modify shared observations', t => {
  const f = fixture(t)
  const stale = f.open()
  query(stale)
  const current = f.open({ members: [admin, { ...other, subject: 'replacement' }, viewer] })
  const before = f.snapshot()
  f.time(minute)
  assert.throws(() => query(stale, other), { status: 403 })
  assert.deepEqual(f.snapshot(), before)
  expectEscalation(current, minute, 0, 'observing')
})

for (const nextSites of [[sites[0]], [...sites, { id: 'c', label: 'C' }], [sites[0], { id: 'c', label: 'C' }]]) {
  test(`rejects stale site scope when current site IDs are ${nextSites.map(site => site.id).join(',')}`, t => {
    const f = fixture(t)
    const stale = f.open()
    query(stale)
    const current = f.open({ sites: nextSites, devices: devices.filter(device => nextSites.some(site => site.id === device.site)) })
    const before = f.snapshot()
    f.time(minute)
    assert.throws(() => query(stale), { status: 503 })
    assert.deepEqual(f.snapshot(), before)
    assert.equal(query(current).asOf, timestamp(minute))
  })
}

test('explicit observation requires a write reservation even for an empty queue', t => {
  const f = fixture(t)
  const registry = f.open({ devices: [] })
  f.sql(db => {
    db.exec('BEGIN IMMEDIATE')
    try {
      assert.deepEqual(registry.siteReviewQueue(admin, new URLSearchParams(), true).items, [])
      assert.throws(() => query(registry), { status: 503 })
    } finally {
      db.exec('ROLLBACK')
    }
  })
  assert.deepEqual(query(registry).items, [])
  assert.deepEqual(f.snapshot(), { current: [], audit: [] })
})

test('audit persistence failure rolls back observation and audit writes for the whole queue', t => {
  const f = fixture(t)
  const registry = f.open()
  query(registry)
  for (let offset = 3 * minute; offset < 15 * minute; offset += 3 * minute) {
    f.time(offset)
    query(registry)
  }
  const before = f.snapshot()
  f.sql(db => db.exec(`
    CREATE TRIGGER reject_b_review BEFORE INSERT ON site_review_escalation_audit
    WHEN NEW.site = 'b' AND NEW.level = 'review'
    BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END
  `))
  f.time(15 * minute)
  assert.throws(() => query(registry), { status: 503 })
  assert.deepEqual(f.snapshot(), before)
  f.sql(db => db.exec('DROP TRIGGER reject_b_review'))
  expectEscalation(registry, 15 * minute, 0, 'review')
  assert.equal(f.snapshot().audit.length, 4)
})

test('an AFTER INSERT audit clone under another observation ID rolls back both sites', t => {
  const f = fixture(t)
  const registry = f.open()
  const before = f.snapshot()
  f.sql(db => db.exec(`
    CREATE TRIGGER clone_b AFTER INSERT ON site_review_escalation_audit
    WHEN NEW.site = 'b' AND NEW.observation_id <> 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa'
    BEGIN
      INSERT INTO site_review_escalation_audit
        (site, basis, since, level, recorded_at, actor_hash, observation_id)
      VALUES (NEW.site, NEW.basis, NEW.since, NEW.level, NEW.recorded_at, NEW.actor_hash,
              'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa');
    END
  `))
  assert.throws(() => query(registry), { status: 503 })
  assert.deepEqual(f.snapshot(), before)
  f.sql(db => db.exec('DROP TRIGGER clone_b'))
  expectEscalation(registry, 0, 0, 'observing')
  assert.equal(f.snapshot().audit.length, 2)
})

for (const [level, threshold] of [['review', 15 * minute], ['priority', 60 * minute]]) {
  test(`rejects ${level} recorded a full three minutes after its threshold`, t => {
    const f = fixture(t)
    const registry = f.open()
    for (let offset = 0; offset < threshold; offset += 3 * minute) {
      f.time(offset)
      query(registry)
    }
    f.time(threshold - 1)
    query(registry)
    const limit = threshold + 3 * minute
    f.time(limit - 1)
    expectEscalation(registry, limit - 1, 0, level)
    f.time(limit)
    expectEscalation(registry, limit, 0, level)
    f.sql(db => assert.equal(db.prepare(`
      UPDATE site_review_escalation_audit SET recorded_at = ?
      WHERE site = 'b' AND level = ? AND recorded_at = ?
    `).run(timestamp(limit), level, timestamp(limit - 1)).changes, 1))
    const before = f.snapshot()
    f.time(limit + 1)
    assert.throws(() => query(registry), { status: 503 })
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const [name, tampering] of [
  ['extended-year ISO timestamp', `
    UPDATE site_review_observation SET since = '-000001-01-01T00:00:00.000Z',
      last_seen = '-000001-01-01T00:00:00.000Z' WHERE site = 'b';
    UPDATE site_review_escalation_audit SET since = '-000001-01-01T00:00:00.000Z',
      recorded_at = '-000001-01-01T00:00:00.000Z' WHERE site = 'b';
  `],
  ...['aaaaaaaa-aaaa-1aaa-8aaa-aaaaaaaaaaaa', 'aaaaaaaa-aaaa-4aaa-7aaa-aaaaaaaaaaaa'].map(id =>
    [`invalid UUIDv4 ${id}`, `
      UPDATE site_review_observation SET observation_id = '${id}' WHERE site = 'b';
      UPDATE site_review_escalation_audit SET observation_id = '${id}' WHERE site = 'b';
    `]),
]) {
  test(`rejects matching observation and audit with ${name}`, t => {
    const f = fixture(t)
    const registry = f.open()
    query(registry)
    f.sql(db => db.exec(tampering))
    const before = f.snapshot()
    f.time(minute)
    assert.throws(() => query(registry), { status: 503 })
    assert.deepEqual(f.snapshot(), before)
  })
}

for (const tampering of [
  "DELETE FROM site_review_escalation_audit WHERE site = 'b' AND level = 'review'",
  "UPDATE site_review_escalation_audit SET observation_id = 'different' WHERE site = 'b' AND level = 'review'",
  "UPDATE site_review_observation SET level = 'priority' WHERE site = 'b'",
]) {
  test(`rejects inconsistent current observation and stage audit: ${tampering}`, t => {
    const f = fixture(t)
    const registry = f.open()
    for (let offset = 0; offset <= 15 * minute; offset += 3 * minute) {
      f.time(offset)
      query(registry)
    }
    f.sql(db => db.exec(tampering))
    const before = f.snapshot()
    f.time(16 * minute)
    assert.throws(() => query(registry), { status: 503 })
    assert.deepEqual(f.snapshot(), before)
  })
}
