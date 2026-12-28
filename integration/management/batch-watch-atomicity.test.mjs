import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const devices = ['a', 'b', 'c'].map(letter => ({
  id: `pc-${letter}`, name: `PC ${letter}`, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))
const now = Date.parse('2026-05-01T12:00:00.000Z')
const missing = { status: 404, code: 'not-found' }
const tables = ['report_watch', 'report_watch_scope', 'report_watch_audit', 'report_watch_batch',
  'report_watch_batch_target', 'report_watch_batch_audit', 'report_watch_history_audit']

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-atomicity-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let inspect
  t.after(() => {
    inspect?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db, devices, members: [admin, other], sites: [{ id: 's1', label: 'Seoul' }],
    organization: { id: 'org', label: 'Fleet' },
  })
  inspect = new DatabaseSync(db, { enableForeignKeyConstraints: false })
  return {
    inspect, registry,
    request(selected = devices.slice(0, 2), member = admin) {
      return { operationId: randomUUID(), targets: selected.map(({ id }) => ({
        id, editVersion: registry.detail(member, id).device.editVersion,
      })) }
    },
    start: (body, member = admin) => registry.startWatchBatch(member, body),
    read: body => registry.watchBatch(admin, body.operationId),
    history: (query = '', member = admin) => registry.watchBatchHistory(member, new URLSearchParams(query)),
    snapshot: () => tables.map(table => {
      const rows = inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`)
      rows.setReadBigInts(true)
      return rows.all()
    }),
  }
}

const internal = error => error instanceof Error && error.status === undefined
const batchAuditMutations = [
  ['deleted', 'DELETE FROM report_watch_batch_audit WHERE ordinal = NEW.ordinal'],
  ['rewritten', "UPDATE report_watch_batch_audit SET actor_hash = 'other' WHERE ordinal = NEW.ordinal"],
]

for (const [label, trigger, error = internal] of [
  ['ignored batch insert', 'BEFORE INSERT ON report_watch_batch BEGIN SELECT RAISE(IGNORE); END'],
  ['ignored second target', 'BEFORE INSERT ON report_watch_batch_target WHEN NEW.ordinal = 1 BEGIN SELECT RAISE(IGNORE); END'],
  ['ignored start audit', "BEFORE INSERT ON report_watch_batch_audit WHEN NEW.action = 'start' BEGIN SELECT RAISE(IGNORE); END"],
  ...batchAuditMutations.map(([label, sql]) => [`${label} start audit`,
    `AFTER INSERT ON report_watch_batch_audit WHEN NEW.action = 'start' BEGIN ${sql}; END`]),
  ['rewritten target watch', `AFTER INSERT ON report_watch_batch_target WHEN NEW.ordinal = 1 BEGIN
    UPDATE report_watch_batch_target SET watch_id = NULL, exclusion = 'busy'
    WHERE operation_id = NEW.operation_id AND ordinal = NEW.ordinal; END`],
  ['rewritten exclusion', `AFTER INSERT ON report_watch_batch_target WHEN NEW.ordinal = 1 BEGIN
    UPDATE report_watch_batch_target SET exclusion = 'busy'
    WHERE operation_id = NEW.operation_id AND ordinal = NEW.ordinal; END`],
  ['failed commit', `AFTER INSERT ON report_watch_batch BEGIN INSERT INTO deferred_child VALUES (1); END`,
    { code: 'ERR_SQLITE_ERROR', errcode: 787 }],
]) {
  test(`batch start rolls back on ${label} and retries the same operation`, t => {
    const f = fixture(t)
    const suspended = label === 'rewritten exclusion'
    if (suspended) {
      const { id } = devices[1]
      const { revision } = f.registry.detail(admin, id).device.reportControl
      f.registry.controlReport(admin, id, { action: 'suspend', revision })
    }
    const body = f.request()
    f.inspect.exec(`
      CREATE TABLE deferred_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE deferred_child (id INTEGER REFERENCES deferred_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER reject_write ${trigger};
    `)
    const before = f.snapshot()
    assert.throws(() => f.start(body), error)
    assert.deepEqual(f.snapshot(), before)
    assert.deepEqual(f.inspect.prepare('SELECT * FROM deferred_child').all(), [])
    assert.throws(() => f.read(body), missing)
    f.inspect.exec('DROP TRIGGER reject_write')
    const started = f.start(body)
    assert.equal(started.operationId, body.operationId)
    assert.deepEqual(started.items.map(item => item.state), ['waiting', suspended ? 'suspended' : 'waiting'])
    assert.deepEqual(f.start(body), started)
  })
}

for (const action of ['read', 'replay']) {
  for (const [label, trigger] of [
    ['ignored', `BEFORE INSERT ON report_watch_batch_audit WHEN NEW.action = '${action}'
      BEGIN SELECT RAISE(IGNORE); END`],
    ...batchAuditMutations.map(([label, sql]) => [label,
      `AFTER INSERT ON report_watch_batch_audit WHEN NEW.action = '${action}' BEGIN ${sql}; END`]),
  ]) test(`${label} ${action} audit rolls back expiry for every batch target`, t => {
    const f = fixture(t)
    const body = f.request()
    const started = f.start(body)
    assert.deepEqual(started.items.map(item => item.state), ['waiting', 'waiting'])
    const call = () => action === 'read' ? f.read(body) : f.start(body)
    t.mock.timers.setTime(now + 900_000)
    f.inspect.exec(`CREATE TRIGGER reject_write ${trigger};`)
    const before = f.snapshot()
    assert.throws(call, internal)
    assert.deepEqual(f.snapshot(), before)
    f.inspect.exec('DROP TRIGGER reject_write')
    assert.deepEqual(call().items, started.items.map(item => ({
      ...item, state: 'expired', finishedAt: new Date(now + 900_000).toISOString(),
    })))
    assert.deepEqual(f.inspect.prepare('SELECT action FROM report_watch_batch_audit ORDER BY ordinal').all()
      .map(row => row.action), ['start', action])
  })
}

for (const [label, sql] of [
  ['deleted', 'DELETE FROM report_watch_history_audit WHERE rowid = NEW.rowid'],
  ['rewritten', 'UPDATE report_watch_history_audit SET returned_count = 0 WHERE rowid = NEW.rowid'],
]) {
  test(`${label} history audit rolls back and allows a clean retry`, t => {
    const f = fixture(t)
    const body = f.request()
    f.start(body)
    f.history()
    f.inspect.exec(`CREATE TRIGGER reject_write AFTER INSERT ON report_watch_history_audit BEGIN ${sql}; END;`)
    const before = f.snapshot()
    assert.throws(() => f.history(), internal)
    assert.deepEqual(f.snapshot(), before)
    f.inspect.exec('DROP TRIGGER reject_write')
    assert.deepEqual(f.history().items.map(item => item.operationId), [body.operationId])
    assert.deepEqual(f.snapshot().at(-1).map(row => ({ ...row })), [
      ...before.at(-1).map(row => ({ ...row })),
      { actor_hash: actorHash(admin), recorded_at: new Date(now).toISOString(), returned_count: 1n },
    ])
  })
}

for (const [label, sql] of [
  ['deleted target', 'DELETE FROM report_watch_batch_target WHERE operation_id = ? AND ordinal = 1'],
  ['ordinal gap', 'UPDATE report_watch_batch_target SET ordinal = 2 WHERE operation_id = ? AND ordinal = 1'],
  ['out-of-range ordinal', `UPDATE report_watch_batch_target SET ordinal = 9223372036854775807
    WHERE operation_id = ? AND ordinal = 1`],
  ['out-of-range target generation', `UPDATE report_watch_batch_target SET generation = 9223372036854775807
    WHERE operation_id = ? AND ordinal = 1`],
  ['duplicate device', "UPDATE report_watch_batch_target SET id = 'pc-a' WHERE operation_id = ? AND ordinal = 1"],
  ['missing start audit', "DELETE FROM report_watch_batch_audit WHERE action = 'start' AND operation_id = ?"],
  ['duplicate start audit from another actor', `INSERT INTO report_watch_batch_audit
    (operation_id, actor_hash, recorded_at, action, target_count)
    SELECT operation_id, 'other', recorded_at, action, target_count FROM report_watch_batch_audit
    WHERE action = 'start' AND operation_id = ?`],
  ['incorrect start count', "UPDATE report_watch_batch_audit SET target_count = 101 WHERE action = 'start' AND operation_id = ?"],
  ['out-of-range start count', `UPDATE report_watch_batch_audit SET target_count = 9223372036854775807
    WHERE action = 'start' AND operation_id = ?`],
  ['incorrect start actor', "UPDATE report_watch_batch_audit SET actor_hash = 'other' WHERE action = 'start' AND operation_id = ?"],
  ['incorrect start time', "UPDATE report_watch_batch_audit SET recorded_at = 'other' WHERE action = 'start' AND operation_id = ?"],
  ['missing watch', 'DELETE FROM report_watch WHERE operation_id IN (SELECT watch_id FROM report_watch_batch_target WHERE operation_id = ?)'],
  ...["actor_hash = 'other'", "id = 'pc-c'", 'generation = 2', "binding = 'other'", "started_at = 'other'"].map(
    change => [change, `UPDATE report_watch SET ${change} WHERE operation_id =
      (SELECT watch_id FROM report_watch_batch_target WHERE operation_id = ? AND ordinal = 1)`]),
]) {
  test(`batch with ${label} stays hidden from detail, replay and history`, t => {
    const f = fixture(t)
    const broken = f.request()
    const started = f.start(broken)
    const healthy = f.request([devices[2]])
    f.start(healthy)
    if (label === 'duplicate device') {
      // Keep each watch reference consistent so only duplicate IDs invalidate this batch.
      const { binding } = f.inspect.prepare('SELECT binding FROM report_watch WHERE operation_id = ?').get(started.items[0].watchId)
      f.inspect.prepare('UPDATE report_watch SET id = ?, binding = ?, state = \'cancelled\' WHERE operation_id = ?')
        .run(devices[0].id, binding, started.items[1].watchId)
      f.inspect.prepare('UPDATE report_watch_batch_target SET binding = ? WHERE operation_id = ? AND ordinal = 1')
        .run(binding, broken.operationId)
    }
    f.inspect.prepare(sql).run(broken.operationId)
    t.mock.timers.setTime(now + 900_000)
    const before = f.snapshot()
    assert.throws(() => f.read(broken), missing)
    assert.throws(() => f.start(broken), missing)
    assert.deepEqual(f.snapshot(), before)
    assert.deepEqual(f.history().items.map(item => item.operationId), [healthy.operationId])
    assert.deepEqual(f.snapshot().slice(0, -1), before.slice(0, -1))
  })
}

test('foreign watch reference stays untouched and invalidates a mixed batch and its history cursor', t => {
  const f = fixture(t)
  const id = devices[0].id
  const { revision } = f.registry.detail(admin, id).device.reportControl
  f.registry.controlReport(admin, id, { action: 'suspend', revision })
  const mixed = f.request()
  const started = f.start(mixed)
  assert.deepEqual(started.items.map(item => item.state), ['suspended', 'waiting'])
  assert.deepEqual(f.start(mixed), started)
  const watchDevice = devices[1].id
  const originalId = started.items[1].watchId
  f.registry.reportWatch(admin, watchDevice, {
    action: 'cancel', operationId: originalId, revision: f.registry.reportWatch(admin, watchDevice).revision,
  })
  const { watch: foreign } = f.registry.reportWatch(other, watchDevice, {
    action: 'start', operationId: randomUUID(), revision: f.registry.reportWatch(other, watchDevice).revision,
  })
  const healthy = f.start(f.request([devices[2]], other), other)
  for (let i = 0; i < 20; i++) f.start(f.request([devices[2]]))
  const { total, nextCursor } = f.history()
  assert.equal(total, 21)
  assert.equal(f.history(`cursor=${nextCursor}`).items.length, 1)

  f.inspect.prepare('UPDATE report_watch_batch_target SET watch_id = ? WHERE watch_id = ?')
    .run(foreign.operationId, originalId)
  const before = f.snapshot()
  assert.throws(() => f.history(`cursor=${nextCursor}`), { status: 400, code: 'cursor-expired' })
  assert.deepEqual(f.snapshot(), before)
  t.mock.timers.setTime(now + 900_000)
  assert.throws(() => f.read(mixed), missing)
  assert.throws(() => f.start(mixed), missing)
  assert.deepEqual(f.snapshot(), before)
  const history = f.history()
  assert.equal(history.total, 20)
  assert.equal(history.nextCursor, null)
  assert.ok(history.items.every(item => item.operationId !== mixed.operationId))
  assert.deepEqual(f.history('', other).items.map(item => item.operationId), [healthy.operationId])
  assert.equal(f.inspect.prepare('SELECT state FROM report_watch WHERE operation_id = ?').get(foreign.operationId).state,
    'waiting')
  assert.deepEqual(f.snapshot().slice(0, -1), before.slice(0, -1))
})

test('start audit lookup searches a non-unique partial index by operation_id', t => {
  const { inspect } = fixture(t)
  const plan = inspect.prepare(`
    EXPLAIN QUERY PLAN
    SELECT actor_hash, recorded_at, target_count FROM report_watch_batch_audit
    WHERE operation_id = ? AND action = 'start'
  `).all(randomUUID()).map(row => row.detail)
  const indexes = inspect.prepare("PRAGMA index_list('report_watch_batch_audit')").all()
  assert.ok(indexes.some(index => index.partial === 1 && index.unique === 0 &&
    plan.includes(`SEARCH report_watch_batch_audit USING INDEX ${index.name} (operation_id=?)`)), plan.join('\n'))
})
