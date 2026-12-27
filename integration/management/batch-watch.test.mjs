import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash, isOperationId, snapshotHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const devices = Array.from({ length: 101 }, (_, index) => ({
  id: `pc-${index}`, name: `PC ${index}`, site: 's1', generation: 1,
  fingerprint: index.toString(16).padStart(64, '0'),
}))
const [first, second, third] = devices
const now = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(now + offset).toISOString()
const invalid = { status: 400, code: 'invalid-watch-batch' }
const missing = { status: 404, code: 'not-found' }
const stale = { status: 409, code: 'stale-watch-batch' }

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const dir = mkdtempSync(join(tmpdir(), 'rete-watch-batch-'))
  const db = join(dir, 'registry.db')
  const inspect = new DatabaseSync(db)
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    inspect.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    inspect,
    open(selected = [first, second, third]) {
      const registry = createRegistry({
        db, devices: selected, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
        members: [admin, other, viewer],
      })
      registries.push(registry)
      return registry
    },
  }
}

function request(registry, selected) {
  return {
    operationId: randomUUID(),
    targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
  }
}

function individual(registry, { id }, action, operationId = randomUUID()) {
  const { revision } = registry.reportWatch(admin, id)
  return registry.reportWatch(admin, id, { action, operationId, revision }).watch
}

function control(registry, { id }, action) {
  const { revision } = registry.detail(admin, id).device.reportControl
  return registry.controlReport(admin, id, { action, revision })
}

test('100 ordered targets and one server start time persist across restart', t => {
  const { open, inspect } = setup(t)
  const registry = open(devices)
  const selected = devices.slice(0, 100).reverse()
  const body = request(registry, selected)
  const page = registry.startWatchBatch(admin, body)
  const { scopeRevision, operationId, startedAt, snapshotHash: hash, items } = page
  assert.equal(registry.me(admin).batchWatchSupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'batchWatchSupported'), false)
  assert.equal(scopeRevision, registry.me(admin).scopeRevision)
  assert.equal(operationId, body.operationId)
  assert.equal(startedAt, iso(0))
  assert.equal(hash, snapshotHash(selected))
  assert.equal(new Set(items.map(item => item.watchId)).size, 100)
  assert.deepEqual(items, selected.map(({ id, generation }, index) => {
    const { watchId } = items[index]
    assert.ok(isOperationId(watchId))
    assert.equal(registry.reportWatch(admin, id).watch.startedAt, startedAt)
    return { id, generation, state: 'waiting', watchId, finishedAt: null, sequence: null }
  }))
  const reopened = open(devices)
  const nextScope = reopened.me(admin).scopeRevision
  assert.notEqual(nextScope, scopeRevision)
  assert.deepEqual(reopened.watchBatch(admin, operationId), { ...page, scopeRevision: nextScope })
  assert.deepEqual(reopened.startWatchBatch(admin, body), { ...page, scopeRevision: nextScope })
  assert.deepEqual(inspect.prepare('SELECT * FROM report_watch_batch_audit ORDER BY ordinal').all()
    .map(row => [row.operation_id, row.actor_hash, row.recorded_at, row.action, row.target_count]),
  ['start', 'read', 'replay'].map(action => [operationId, actorHash(admin), iso(0), action, 100]))
})

test('validation, authorization and retry precedence keep the original request immutable', t => {
  const { open, inspect } = setup(t)
  const registry = open()
  const body = request(registry, [first, second])
  const [a, b] = body.targets
  for (const malformed of [null, { ...body, extra: true }, { ...body, operationId: body.operationId + '\n' },
    ...[[], [a, a], [a, , b], [{ ...a, extra: true }], [{ ...a, editVersion: a.editVersion + '\n' }],
      Array(101).fill(a)].map(targets => ({ ...body, targets }))]) {
    assert.throws(() => registry.startWatchBatch(admin, malformed), invalid)
  }
  assert.throws(() => registry.watchBatch(admin, 'malformed'), missing)
  assert.throws(() => registry.startWatchBatch(null, body), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.watchBatch(viewer, body.operationId), { status: 403, code: 'forbidden' })
  assert.throws(() => registry.startWatchBatch(viewer, body), { status: 403, code: 'forbidden' })
  assert.throws(() => registry.startWatchBatch(admin, { ...body, targets: [a, { ...b, id: 'missing' }] }), missing)
  assert.throws(() => registry.startWatchBatch(admin, { ...body, targets: [a, { ...b, editVersion: '0'.repeat(64) }] }), stale)
  registry.assign(admin, { targets: [a], changes: { group: 'Original' } })
  const original = request(registry, [first, second])
  const page = registry.startWatchBatch(admin, original)
  assert.throws(() => registry.watchBatch(other, original.operationId), missing)
  const reordered = { ...original, targets: [...original.targets].reverse() }
  assert.throws(() => registry.startWatchBatch(other, reordered), missing)
  assert.throws(() => registry.startWatchBatch(admin, reordered), stale)
  const count = () => inspect.prepare('SELECT count(*) AS n FROM report_watch_scope').get().n
  assert.equal(count(), 1)
  registry.assign(admin, { targets: [original.targets[0]], changes: { group: 'Changed' } })
  assert.deepEqual(registry.startWatchBatch(admin, original), page)
  assert.deepEqual(registry.watchBatch(admin, original.operationId), page)
  assert.equal(count(), 0)
})

for (const [label, changed] of [
  ['site movement', [{ ...first, site: 's2' }, second]],
  ['replacement', [{ ...first, generation: 2, fingerprint: devices[100].fingerprint }, second]],
  ['retirement', [second]],
]) {
  test(`${label} hides the whole batch even when retry targets differ`, t => {
    const { open } = setup(t)
    const registry = open()
    const body = request(registry, [first, second])
    registry.startWatchBatch(admin, body)
    const reopened = open(changed)
    assert.throws(() => reopened.watchBatch(admin, body.operationId), missing)
    assert.throws(() => reopened.startWatchBatch(admin, { ...body, targets: body.targets.slice(1) }), missing)
  })
}

test('exclusions stay fixed and later individual watches do not replace batch rows', t => {
  const { open } = setup(t)
  const registry = open(devices.slice(0, 4))
  const fourth = devices[3]
  control(registry, first, 'suspend')
  const busy = individual(registry, second, 'start')
  const body = request(registry, [first, second, third, fourth])
  const page = registry.startWatchBatch(admin, body)
  assert.deepEqual(page.items.slice(0, 2), ['suspended', 'busy'].map((state, index) => ({
    id: devices[index].id, generation: 1, state, watchId: null, finishedAt: null, sequence: null,
  })))
  t.mock.timers.setTime(now + 1)
  control(registry, first, 'resume')
  individual(registry, second, 'cancel', busy.operationId)
  individual(registry, third, 'cancel', page.items[2].watchId)
  individual(registry, third, 'start')
  registry.report(fourth.fingerprint, { id: fourth.id, generation: 1, sequence: 3, os: 'linux', version: '1.0.0' })
  const reopened = open(devices.slice(0, 4))
  const read = reopened.watchBatch(admin, body.operationId)
  assert.deepEqual(read.items, [
    ...page.items.slice(0, 2),
    { ...page.items[2], state: 'cancelled', finishedAt: iso(1) },
    { ...page.items[3], state: 'received', finishedAt: iso(1), sequence: 3 },
  ])
  assert.equal(read.snapshotHash, page.snapshotHash)
})

for (const [offset, state] of [[900_000, 'expired'], [-1, 'interrupted']]) {
  test(`settles ${state} before busy check and rolls back on audit failure`, t => {
    const { open, inspect } = setup(t)
    const registry = open()
    const original = request(registry, [first])
    const page = registry.startWatchBatch(admin, original)
    const next = request(registry, [first, second])
    const reject = (table, when = '') => inspect.exec(`
      CREATE TRIGGER reject_audit BEFORE INSERT ON ${table} ${when}
      BEGIN SELECT RAISE(ABORT, 'audit rejected'); END;
    `)
    const restore = () => inspect.exec('DROP TRIGGER reject_audit')
    const states = () => inspect.prepare('SELECT state FROM report_watch ORDER BY ordinal').all().map(row => row.state)
    t.mock.timers.setTime(now + offset)
    reject('report_watch_audit', "WHEN NEW.state = 'waiting'")
    assert.throws(() => registry.startWatchBatch(admin, next), /audit rejected/)
    assert.deepEqual(states(), ['waiting'])
    restore()
    reject('report_watch_batch_audit')
    assert.throws(() => registry.startWatchBatch(admin, next), /audit rejected/)
    assert.throws(() => registry.watchBatch(admin, original.operationId), /audit rejected/)
    assert.throws(() => registry.startWatchBatch(admin, original), /audit rejected/)
    assert.deepEqual(states(), ['waiting'])
    restore()
    assert.throws(() => registry.watchBatch(admin, next.operationId), missing)
    const started = registry.startWatchBatch(admin, next)
    assert.equal(started.startedAt, iso(offset))
    assert.deepEqual(states(), [state, 'waiting', 'waiting'])
    assert.deepEqual(registry.watchBatch(admin, original.operationId).items, [
      { ...page.items[0], state, finishedAt: iso(Math.max(0, offset)) },
    ])
  })
}
