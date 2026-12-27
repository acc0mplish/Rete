import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const sources = [
  ['service_inventory_audit', 'inventory:read'],
  ['service_watch_audit', 'report-watches:read'],
  ['service_policy_audit', 'policy-evidence:read'],
]
const now = Date.parse('2026-12-28T12:34:56.789Z')
const start = now - 86_400_000
const timestamp = milliseconds => new Date(milliseconds).toISOString()
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['active'] }
const selectedSite = ' 서울. A+B&C '
const select = siteId => new URLSearchParams({ siteId })

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-service-audit-summary-'))
  const filename = join(directory, 'registry.sqlite')
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db: filename,
    organization: { id: 'org', label: 'Synthetic' },
    sites: [
      { id: 'active', label: 'Active' },
      { id: 'other-active', label: 'Other active' },
      { id: selectedSite, label: 'Selected site' },
    ],
    members: [admin, viewer],
    devices: [],
    serviceReaders: [],
  })
  db = new DatabaseSync(filename)
  const scopeRevision = registry.me(admin).scopeRevision
  const tableRows = table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
    .map(row => ({ ...row }))
  return {
    db, scopeRevision,
    read: (member = admin, query = '') => registry.serviceAuditSummary(member, new URLSearchParams(query)),
    reads: () => tableRows('service_summary_read_audit'),
    siteReads: () => tableRows('service_site_summary_read_audit'),
    originals: () => sources.map(([table]) => tableRows(table)),
    insert([table, action], {
      time = now, service = 'revoked-reader', org = 'org', site = 'active',
      group = 'a'.repeat(64), result = 'ok', count = 0,
    } = {}) {
      db.prepare(`
        INSERT INTO ${table} (received_at, service_id, organization_id, site_id, group_id, action, result, returned_count)
        VALUES (?, ?, ?, ?, ?, ?, ?, ?)
      `).run(timestamp(time), service, org, site, group, action, result, count)
    },
  }
}

function item(action, values = {}) {
  return { action, ok: 0, denied: 0, invalidQuery: 0, cursorExpired: 0, returnedCount: 0, lastAt: null, ...values }
}

function envelope(f, items) {
  return { scopeRevision: f.scopeRevision, asOf: timestamp(now), from: timestamp(start), items }
}

test('service audit aggregates three actions with one clock read and preserves original audit rows', t => {
  const f = fixture(t)
  const clock = t.mock.method(Date, 'now', () => now)
  const [inventory, watches, policy] = sources
  f.insert(inventory, { time: start + 1, count: 20 })
  f.insert(inventory, { time: now - 3, count: 20, site: 'other-active' })
  f.insert(inventory, { time: now - 2, result: 'invalid-query', count: 5 })
  f.insert(inventory, { time: now - 1, result: 'cursor-expired' })
  f.insert(inventory, { time: now, result: 'denied' })
  f.insert(watches, { time: now - 10, result: 'denied' })
  f.insert(policy, { time: now - 20, count: 3 })

  for (const source of sources) {
    for (const excluded of [
      { time: start - 1 }, { time: start }, { time: now + 1 },
      { org: 'other-org' }, { org: null }, { site: 'removed-site' }, { site: null },
      { service: null }, { service: '' }, { service: 'x'.repeat(65) }, { service: 'bad/id' },
      { group: null }, { group: 'a'.repeat(63) }, { group: 'A'.repeat(64) }, { group: 'g'.repeat(64) },
    ]) f.insert(source, { count: 19, ...excluded })
    const [table] = source
    const indexes = f.db.prepare('SELECT name FROM pragma_index_list(?)').all(table)
    const indexColumns = f.db.prepare('SELECT name FROM pragma_index_info(?) ORDER BY seqno')
    assert.ok(indexes.some(({ name }) => hasScopeTimeColumns(indexColumns.all(name))), table)
  }
  const before = f.originals()
  assert.deepEqual(f.read(), envelope(f, [
    item(inventory[1], { ok: 2, denied: 1, invalidQuery: 1, cursorExpired: 1, returnedCount: 40, lastAt: timestamp(now) }),
    item(watches[1], { denied: 1, lastAt: timestamp(now - 10) }),
    item(policy[1], { ok: 1, returnedCount: 3, lastAt: timestamp(now - 20) }),
  ]))
  assert.equal(clock.mock.callCount(), 1)
  assert.deepEqual(f.reads(), [{ organization_id: 'org', actor_hash: actorHash(admin), recorded_at: timestamp(now) }])
  assert.deepEqual(f.originals(), before)
})

function hasScopeTimeColumns(columns) {
  return columns.map(({ name }) => name).join(',') === 'organization_id,site_id,received_at'
}

test('service audit rejects unauthorized members and query keys before recording an empty summary', t => {
  const f = fixture(t)
  t.mock.method(Date, 'now', () => now)
  assert.throws(() => f.read(null), { status: 401 })
  assert.throws(() => f.read({ ...viewer, role: 'admin' }), { status: 403 })
  assert.throws(() => f.read({ ...admin, subject: 'unknown' }), { status: 403 })
  assert.throws(() => f.read(admin, 'site=active'), { status: 400, code: 'invalid-query' })
  assert.deepEqual(f.reads(), [])
  assert.deepEqual(f.read(), envelope(f, sources.map(([, action]) => item(action))))
  assert.equal(f.reads().length, 1)
})

test('service audit withholds the summary when SQLite ignores the audit insert', t => {
  const f = fixture(t)
  f.db.exec(`
    CREATE TRIGGER ignore_summary BEFORE INSERT ON service_summary_read_audit
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => f.read(), /service summary audit insertion failed/)
  assert.deepEqual(f.reads(), [])
})

test('service audit rolls back a failed audit insertion and allows retry', t => {
  const f = fixture(t)
  t.mock.method(Date, 'now', () => now)
  f.read()
  const before = f.reads()
  f.db.exec(`
    CREATE TRIGGER reject_summary AFTER INSERT ON service_summary_read_audit
    BEGIN SELECT RAISE(FAIL, 'synthetic audit failure'); END
  `)
  assert.throws(() => f.read())
  assert.deepEqual(f.reads(), before)
  f.db.exec('DROP TRIGGER reject_summary')
  assert.deepEqual(f.read(), envelope(f, sources.map(([, action]) => item(action))))
  assert.equal(f.reads().length, 2)
})

test('selected service audit isolates all three actions and records empty selections', t => {
  const f = fixture(t)
  t.mock.method(Date, 'now', () => now)
  const items = sources.map((source, index) => {
    const count = index + 1
    for (const result of ['ok', 'denied', 'invalid-query', 'cursor-expired']) {
      f.insert(source, { site: selectedSite, result, count })
    }
    f.insert(source, { site: selectedSite, service: null, count: 19 })
    f.insert(source, { site: selectedSite, group: null, count: 19 })
    f.insert(source, { site: null, count: 19 })
    f.insert(source, { site: 'other-active', count: 19 })
    return item(source[1], {
      ok: 1, denied: 1, invalidQuery: 1, cursorExpired: 1, returnedCount: count, lastAt: timestamp(now),
    })
  })
  const originals = f.originals()
  assert.deepEqual(f.read(admin, select(selectedSite)), { ...envelope(f, items), siteId: selectedSite })
  assert.deepEqual(f.read(admin, select('active')), {
    ...envelope(f, sources.map(([, action]) => item(action))), siteId: 'active',
  })
  assert.deepEqual(f.siteReads(), [selectedSite, 'active'].map(site_id => ({
    organization_id: 'org', actor_hash: actorHash(admin), site_id, recorded_at: timestamp(now),
  })))
  assert.deepEqual(f.reads(), [])
  assert.deepEqual(f.originals(), originals)
})

test('selected service audit rejects invalid queries and forbidden sites before recording a read', t => {
  const f = fixture(t)
  for (const query of ['siteId=', 'siteId=%20', 'siteId=active&siteId=active', 'siteId=active&extra=x']) {
    assert.throws(() => f.read(admin, query), { status: 400, code: 'invalid-query' })
  }
  for (const siteId of ['removed-site', selectedSite.trim(), selectedSite.toLowerCase()]) {
    assert.throws(() => f.read(admin, select(siteId)), { status: 403, code: 'forbidden' })
  }
  assert.throws(() => f.read(viewer, select(selectedSite)), { status: 403, code: 'forbidden' })
  assert.deepEqual(f.siteReads(), [])
  assert.deepEqual(f.reads(), [])
})

test('selected service audit withholds results and rolls back on insert or commit failure', t => {
  const f = fixture(t)
  const query = select(selectedSite)
  f.db.exec(`
    CREATE TABLE audit_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE audit_child (
      id INTEGER REFERENCES audit_parent(id) DEFERRABLE INITIALLY DEFERRED
    );
  `)
  for (const [timing, statement, error] of [
    ['BEFORE', 'SELECT RAISE(IGNORE)', /audit insertion failed/],
    ['AFTER', "SELECT RAISE(FAIL, 'synthetic audit failure')", /synthetic audit failure/],
    ['AFTER', 'INSERT INTO audit_child VALUES (1)', /FOREIGN KEY constraint failed/],
  ]) {
    f.db.exec(`
      CREATE TRIGGER reject_site_summary ${timing} INSERT ON service_site_summary_read_audit
      BEGIN ${statement}; END
    `)
    assert.throws(() => f.read(admin, query), error)
    assert.deepEqual(f.siteReads(), [])
    assert.deepEqual(f.reads(), [])
    f.db.exec('DROP TRIGGER reject_site_summary')
  }
  assert.equal(f.read(admin, query).siteId, selectedSite)
  assert.equal(f.siteReads().length, 1)
})
