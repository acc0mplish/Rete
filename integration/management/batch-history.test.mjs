import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'https://issuer.test', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const a = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const b = { ...a, id: 'pc2', name: 'PC 2', site: 's2', fingerprint: 'b'.repeat(64) }
const sites = [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }]
const now = Date.parse('2026-12-27T00:00:00.000Z')
const operation = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const dir = mkdtempSync(join(tmpdir(), 'rete-batch-history-'))
  const db = join(dir, 'fleet.sqlite')
  const stored = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    stored.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const open = (overrides = {}) => {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: [a, b], members: [admin, other, viewer], sites,
      organization: { id: 'org', label: 'Organization' }, ...overrides,
    })
    return registry
  }
  open()
  return {
    open, stored,
    list: (query = '', member = admin) => registry.watchBatchHistory(member, new URLSearchParams(query)),
    detail: (n, member = admin) => registry.watchBatch(member, operation(n)),
    session: () => registry.me(admin),
    control({ id }, action) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action, revision })
    },
    cancel({ id }, operationId) {
      const { revision } = registry.reportWatch(admin, id)
      registry.reportWatch(admin, id, { action: 'cancel', operationId, revision })
    },
    report({ id, fingerprint, generation }) {
      registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version: '1.0.0' })
    },
    classify() {
      const { editVersion } = registry.detail(admin, a.id).device
      registry.assign(admin, { targets: [{ id: a.id, editVersion }], changes: { group: 'changed' } })
    },
    start(n, devices = [a], member = admin) {
      const targets = devices.map(({ id }) => ({ id, editVersion: registry.detail(member, id).device.editVersion }))
      return registry.startWatchBatch(member, { operationId: operation(n), targets })
    },
    audit: () => stored.prepare('SELECT actor_hash, recorded_at, returned_count FROM report_watch_history_audit ORDER BY rowid').all(),
  }
}

test('batch history pages 20+1 stable summaries and filters exact devices of the current administrator', t => {
  const fleet = fixture(t)
  for (let n = 21; n >= 1; n--) fleet.start(n, n === 1 ? [b, a] : [a])
  fleet.start(22, [b], other)

  const first = fleet.list()
  assert.deepEqual(Object.keys(first).sort(), ['items', 'nextCursor', 'scopeRevision', 'total'])
  assert.equal(first.scopeRevision, fleet.session().scopeRevision)
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(item => item.operationId), Array.from({ length: 20 }, (_, i) => operation(i + 1)))
  assert.ok(first.nextCursor.length <= 512)
  assert.match(first.nextCursor, /^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/)
  const last = fleet.list(`cursor=${first.nextCursor}`)
  assert.deepEqual(last, {
    scopeRevision: first.scopeRevision, total: 21, nextCursor: null,
    items: [{
      operationId: operation(21), startedAt: new Date(now).toISOString(),
      targetCount: 1, snapshotHash: fleet.detail(21).snapshotHash,
    }],
  })

  const detail = fleet.detail(1)
  assert.deepEqual(fleet.list('device=pc2').items, [{
    operationId: detail.operationId, startedAt: detail.startedAt,
    targetCount: detail.items.length, snapshotHash: detail.snapshotHash,
  }])
  assert.match(first.items[0].snapshotHash, /^[0-9a-f]{64}$/)
  assert.equal(fleet.list('device=PC2').total, 0)
  assert.equal(fleet.list('device=pc').total, 0)
  assert.deepEqual(fleet.list('device=pc2', other).items.map(item => item.operationId), [operation(22)])
  assert.throws(() => fleet.detail(1, other), { status: 404, code: 'not-found' })

  t.mock.timers.setTime(now + 1)
  fleet.start(23)
  assert.equal(fleet.list().items[0].operationId, operation(23))
})

test('batch history validates query, actor and cursor without auditing failed reads', t => {
  const fleet = fixture(t)
  for (let n = 1; n <= 21; n++) fleet.start(n)
  const { nextCursor } = fleet.list('device=pc1')
  const query = `device=pc1&cursor=${nextCursor}`
  const audit = fleet.audit()
  for (const malformed of ['extra=x', 'device=', 'cursor=', 'device=pc1&device=pc1',
    'cursor=a&cursor=b', 'device=pc1%0A', 'device=pc%201', `operationId=${operation(1)}`]) {
    assert.throws(() => fleet.list(malformed), invalid, malformed)
  }
  assert.throws(() => fleet.list('', null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => fleet.list('', viewer), forbidden)
  assert.throws(() => fleet.list(query, other), expired)
  assert.throws(() => fleet.list(`cursor=${nextCursor}`), expired)
  assert.throws(() => fleet.list(query.replace('pc1', 'pc2')), expired)
  assert.throws(() => fleet.list('cursor=malformed'), expired)
  const [payload, signature] = nextCursor.split('.')
  const changed = (signature[0] === 'A' ? 'B' : 'A') + signature.slice(1)
  assert.throws(() => fleet.list(`device=pc1&cursor=${payload}.${changed}`), expired)
  assert.deepEqual(fleet.audit(), audit)

  fleet.start(22)
  assert.throws(() => fleet.list(query), expired)
  assert.deepEqual(fleet.audit(), audit)
})

test('batch continuation retains the first cursor issue time across pages', t => {
  const fleet = fixture(t)
  for (let n = 1; n <= 41; n++) fleet.start(n)
  const first = fleet.list()
  t.mock.timers.setTime(now + 299_999)
  const second = fleet.list(`cursor=${first.nextCursor}`)
  assert.equal(second.items.length, 20)
  assert.ok(second.nextCursor)
  t.mock.timers.setTime(now + 300_000)
  assert.throws(() => fleet.list(`cursor=${second.nextCursor}`), expired)
  assert.throws(() => fleet.list(`cursor=${first.nextCursor}`), expired)
})

test('classification preserves history while changed binding or registry restart expires pagination', t => {
  const fleet = fixture(t)
  fleet.start(1, [a, b])
  for (let n = 2; n <= 21; n++) fleet.start(n)
  const first = fleet.list('device=pc1')
  const query = `device=pc1&cursor=${first.nextCursor}`
  fleet.classify()
  const classified = fleet.list('device=pc1')
  assert.equal(classified.total, first.total)
  assert.deepEqual(classified.items, first.items)
  assert.deepEqual(fleet.list(query).items.map(item => item.operationId), [operation(21)])

  // Keep the admin session and registration generation fixed while changing the other target's binding.
  fleet.stored.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run(operation(99), b.id)
  assert.equal(fleet.session().scopeRevision, first.scopeRevision)
  assert.throws(() => fleet.list(query), expired)
  const current = fleet.list('device=pc1')
  assert.equal(current.total, 20)
  assert.equal(current.nextCursor, null)
  assert.equal(current.items.some(item => item.operationId === operation(1)), false)

  fleet.start(22)
  const beforeRestart = fleet.list('device=pc1')
  assert.ok(beforeRestart.nextCursor)
  fleet.open()
  const afterRestart = fleet.list('device=pc1')
  assert.notEqual(afterRestart.scopeRevision, beforeRestart.scopeRevision)
  assert.deepEqual(afterRestart.items, beforeRestart.items)
  assert.throws(() => fleet.list(`device=pc1&cursor=${beforeRestart.nextCursor}`), expired)
})

test('current role, site scope, active generation and actor binding hide whole batches', t => {
  const fleet = fixture(t)
  fleet.start(1, [a, b])
  fleet.start(2)
  const demoted = { ...admin, role: 'viewer', sites: ['s1'] }
  fleet.open({ members: [demoted] })
  assert.throws(() => fleet.list('device=pc1', demoted), forbidden)
  const rebound = { ...admin, subject: 'new-subject' }
  fleet.open({ members: [rebound] })
  assert.equal(fleet.list('device=pc1', rebound).total, 0)

  fleet.open({ sites: [sites[0]], devices: [a, b] })
  assert.deepEqual(fleet.list('device=pc1').items.map(item => item.operationId), [operation(2)])
  fleet.open({ devices: [a] })
  assert.deepEqual(fleet.list('device=pc1').items.map(item => item.operationId), [operation(2)])
  fleet.open({ devices: [a, { ...b, generation: 2, fingerprint: 'c'.repeat(64) }] })
  assert.deepEqual(fleet.list('device=pc1').items.map(item => item.operationId), [operation(2)])
  assert.equal(fleet.list('device=pc2').total, 0)
  assert.throws(() => fleet.detail(1), { status: 404, code: 'not-found' })
})

test('batch history audits hits and misses atomically without settling watches or reading batch results', t => {
  const fleet = fixture(t)
  const started = fleet.start(1)
  const readState = () => ['report_watch', 'report_watch_audit', 'report_watch_batch_audit']
    .map(table => fleet.stored.prepare(`SELECT * FROM ${table} ORDER BY ordinal`).all())
  const originalState = readState()
  assert.equal(originalState[0][0].state, 'waiting')
  t.mock.timers.setTime(now + 900_000)
  fleet.stored.exec(`
    CREATE TRIGGER reject_history_audit AFTER INSERT ON report_watch_history_audit
    BEGIN SELECT RAISE(FAIL, 'history audit rejected'); END;
  `)
  assert.throws(() => fleet.list('device=pc1'), /history audit rejected/)
  assert.throws(() => fleet.list('device=missing'), /history audit rejected/)
  assert.deepEqual(fleet.audit(), [])
  assert.deepEqual(readState(), originalState)
  fleet.stored.exec('DROP TRIGGER reject_history_audit')

  assert.deepEqual(fleet.list('device=pc1').items, [{
    operationId: started.operationId, startedAt: started.startedAt,
    targetCount: 1, snapshotHash: started.snapshotHash,
  }])
  assert.deepEqual(fleet.list('device=missing'), {
    scopeRevision: fleet.session().scopeRevision, total: 0, items: [], nextCursor: null,
  })
  assert.deepEqual(readState(), originalState)
  const rows = fleet.stored.prepare('SELECT * FROM report_watch_history_audit ORDER BY rowid').all()
  assert.deepEqual(rows.map(({ actor_hash, recorded_at, returned_count }) => [actor_hash, recorded_at, returned_count]),
    [1, 0].map(count => [actorHash(admin), new Date(now + 900_000).toISOString(), count]))
  assert.doesNotMatch(JSON.stringify(rows), /pc1|missing|issuer\.test|00000000-0000/)
  assert.equal(fleet.detail(1).items[0].state, 'expired')
  assert.equal(fleet.audit().length, 2)
})

test('state filtering matches the same target as device and preserves complete summaries and detail', t => {
  const fleet = fixture(t)
  fleet.control(b, 'suspend')
  const first = fleet.start(1, [a, b])
  fleet.start(2, [a])
  fleet.start(3, [b], other)
  fleet.control(b, 'resume')
  const operations = query => fleet.list(query).items.map(item => item.operationId)

  assert.deepEqual(operations('device=pc1&state=suspended'), [])
  assert.deepEqual(operations('device=pc2&state=waiting'), [])
  assert.deepEqual(operations('device=pc1&state=waiting'), [operation(1)])
  assert.deepEqual(operations('state=busy'), [operation(2)])
  assert.deepEqual(operations('state=attention'), [operation(1), operation(2)])
  assert.deepEqual(fleet.list('state=suspended', other).items.map(item => item.operationId), [operation(3)])
  const filtered = fleet.list('device=pc2&state=suspended')
  assert.deepEqual(filtered, {
    ...fleet.list('device=pc2'), state: 'suspended',
  })
  assert.deepEqual(filtered.items, [{
    operationId: first.operationId, startedAt: first.startedAt, targetCount: 2, snapshotHash: first.snapshotHash,
  }])
  assert.deepEqual(fleet.detail(1).items, first.items)

  fleet.report(a)
  assert.deepEqual(operations('device=pc1&state=received'), [operation(1)])
  assert.deepEqual(operations('device=pc2&state=received'), [])
  assert.deepEqual(operations('state=busy'), [operation(2)])
  fleet.stored.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run(operation(99), b.id)
  assert.deepEqual(operations('device=pc1&state=received'), [])
})

test('state pagination binds the filter and projected matches with the same matching batch set', t => {
  const fleet = fixture(t)
  const started = fleet.start(1, [a, b])
  fleet.cancel(a, started.items[0].watchId)
  fleet.cancel(b, started.items[1].watchId)
  assert.deepEqual(fleet.list('state=cancelled').items.map(item => item.operationId), [operation(1)])
  fleet.control(a, 'suspend')
  for (let n = 2; n <= 21; n++) fleet.start(n)
  const first = fleet.list('state=attention')
  assert.equal(first.total, 21)
  assert.equal(first.state, 'attention')
  assert.deepEqual(first.items.map(item => item.operationId), Array.from({ length: 20 }, (_, i) => operation(i + 1)))
  const cursor = `cursor=${first.nextCursor}`
  const query = `state=attention&${cursor}`
  const last = fleet.list(query)
  assert.equal(last.total, 21)
  assert.equal(last.state, 'attention')
  assert.equal(last.nextCursor, null)
  assert.deepEqual(last.items.map(item => item.operationId), [operation(21)])
  const unfiltered = fleet.list()
  const audit = fleet.audit()
  assert.throws(() => fleet.list(cursor), expired)
  assert.throws(() => fleet.list(`state=suspended&${cursor}`), expired)
  assert.throws(() => fleet.list(query, other), expired)
  assert.throws(() => fleet.list(query, viewer), forbidden)
  for (const malformed of ['state=', 'state=unknown', 'state=Waiting', 'state=waiting%20', 'state=busy&state=busy']) {
    assert.throws(() => fleet.list(malformed), invalid, malformed)
  }
  fleet.stored.prepare("UPDATE report_watch SET state = 'interrupted' WHERE id = ?").run(a.id)
  assert.throws(() => fleet.list(query), expired)
  assert.deepEqual(fleet.audit(), audit)
  const next = fleet.list('state=attention')
  assert.deepEqual(next.items, first.items)
  fleet.stored.prepare("UPDATE report_watch SET state = 'received' WHERE id = ?").run(b.id)
  assert.throws(() => fleet.list(`state=attention&cursor=${next.nextCursor}`), expired)
  assert.equal(fleet.list(`cursor=${unfiltered.nextCursor}`).total, 21)
})

test('state history projects expiration and clock reversal without changing watches or their audits', t => {
  const fleet = fixture(t)
  fleet.start(1)
  t.mock.timers.setTime(now + 899_999)
  for (let n = 2; n <= 22; n++) fleet.start(n)
  const readState = () => ['report_watch', 'report_watch_audit', 'report_watch_batch_audit']
    .map(table => fleet.stored.prepare(`SELECT * FROM ${table} ORDER BY ordinal`).all())
  const original = readState()
  const attention = fleet.list('state=attention')
  assert.equal(attention.total, 21)
  assert.equal(fleet.list('state=waiting').total, 1)
  assert.equal(fleet.list('state=expired').total, 0)
  t.mock.timers.setTime(now + 900_000)
  assert.throws(() => fleet.list(`state=attention&cursor=${attention.nextCursor}`), expired)
  assert.equal(fleet.list('state=waiting').total, 0)
  assert.equal(fleet.list('state=busy').total, 21)
  assert.deepEqual(fleet.list('state=expired').items.map(item => item.operationId), [operation(1)])
  t.mock.timers.setTime(now - 1)
  assert.deepEqual(fleet.list('state=interrupted').items.map(item => item.operationId), [operation(1)])
  assert.equal(fleet.list('state=attention').total, 22)
  assert.deepEqual(readState(), original)
})
