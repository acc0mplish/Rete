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
const devices = ['d', 'c', 'b', 'a'].map(letter => ({
  id: `pc-${letter}`, name: letter, site: 's1', generation: 1, fingerprint: letter.repeat(64),
}))
const [first, second, third, fourth] = devices
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const expires = 900_000
const iso = offset => new Date(epoch + offset).toISOString()
const missing = { status: 404, code: 'not-found' }
const tables = [
  'report_watch', 'report_watch_audit', 'report_watch_scope', 'report_watch_batch',
  'report_watch_batch_target', 'report_watch_batch_retry', 'report_watch_batch_audit', 'report_watch_device_audit',
]

function summary({ operationId, startedAt, snapshotHash, items }) {
  return { operationId, startedAt, snapshotHash, targetCount: items.length }
}

function fixture(t, { chain = false } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-links-'))
  const db = join(directory, 'registry.sqlite')
  const inspect = new DatabaseSync(db)
  const connections = new Set()
  t.after(() => {
    for (const connection of connections) connection.close()
    inspect.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(selected = devices) {
    const connection = createRegistry({
      db, devices: selected, members: [admin, other], organization: { id: 'org', label: 'Fleet' },
      sites: [{ id: 's1', label: 'Seoul' }],
    })
    connections.add(connection)
    return connection
  }
  const registry = open()
  const time = offset => t.mock.timers.setTime(epoch + offset)
  const start = selected => registry.startWatchBatch(admin, {
    operationId: randomUUID(),
    targets: selected.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
  })
  const readEvidence = page => registry.watchBatch(admin, page.operationId, false, true)
  const retry = (page, selected, operationId = randomUUID()) =>
    registry.retryWatchBatch(admin, page.operationId, {
      operationId, snapshotHash: page.snapshotHash, asOf: page.asOf,
      targets: selected.map(({ id }) => {
        const { generation, watchId, state } = page.items.find(item => item.id === id)
        const { status, lastSequence } = page.followUp.find(item => item.id === id)
        return { id, generation, watchId, state, status, lastSequence }
      }),
    })

  const root = start(devices)
  time(expires + 10)
  const evidence = readEvidence(root)
  time(expires + 20)
  const older = retry(evidence, [third], '00000000-0000-4000-8000-000000000003')
  const tied = retry(evidence, [fourth], '00000000-0000-4000-8000-000000000002')
  time(expires + 30)
  const child = retry(evidence, [first, second], '00000000-0000-4000-8000-000000000004')
  let leaf
  if (chain) {
    time(2 * expires + 40)
    const childEvidence = readEvidence(child)
    time(2 * expires + 50)
    leaf = retry(childEvidence, [second])
  }
  return {
    registry, inspect, root, older, tied, child, leaf, start, time, open,
    close() {
      registry.close()
      connections.delete(registry)
    },
    snapshot: () => tables.map(table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()),
  }
}

function readLinks(connection, page, member = admin) {
  return connection.watchBatch(member, page.operationId, false, false, false, true)
}

function rejectsWithoutWrites(f, read, error = missing) {
  const before = f.snapshot()
  assert.throws(read, error)
  assert.deepEqual(f.snapshot(), before)
}

test('links persist across reopen and return only direct relatives in stable order', t => {
  const f = fixture(t, { chain: true })
  f.close()
  const connection = f.open()
  const read = page => readLinks(connection, page).links
  assert.deepEqual(read(f.root), { parent: null, children: [f.child, f.tied, f.older].map(summary) })
  assert.deepEqual(read(f.child), { parent: summary(f.root), children: [summary(f.leaf)] })
  assert.deepEqual(read(f.leaf), { parent: summary(f.child), children: [] })
  assert.deepEqual(read(f.tied), { parent: summary(f.root), children: [] })
})

test('links extend the base page and leave every existing query mode intact', t => {
  const f = fixture(t)
  for (const modes of [[], [true], [false, true], [false, false, true]]) {
    assert.equal(Object.hasOwn(f.registry.watchBatch(admin, f.child.operationId, ...modes), 'links'), false)
  }
  const { links, ...base } = readLinks(f.registry, f.child)
  assert.deepEqual(base, f.registry.watchBatch(admin, f.child.operationId))
  assert.deepEqual(links, { parent: summary(f.root), children: [] })
  assert.deepEqual(readLinks(f.registry, f.start([first])).links, { parent: null, children: [] })
})

test('each direct page records exactly one read audit per included batch', t => {
  const f = fixture(t, { chain: true })
  const audits = f.inspect.prepare(`
    SELECT operation_id, actor_hash, recorded_at, action, target_count
    FROM report_watch_batch_audit WHERE ordinal > ? ORDER BY operation_id
  `)
  const { ordinal } = f.inspect.prepare('SELECT MAX(ordinal) AS ordinal FROM report_watch_batch_audit').get()
  f.time(2 * expires + 60)
  readLinks(f.registry, f.child)
  const expected = [f.root, f.child, f.leaf].map(page => [
    page.operationId, actorHash(admin), iso(2 * expires + 60), 'read', page.items.length,
  ]).sort()
  assert.deepEqual(audits.all(ordinal).map(row => Object.values(row)), expected)
})

test('linked reads reject another admin and rebindings outside the current batch', t => {
  const f = fixture(t)
  rejectsWithoutWrites(f, () => readLinks(f.registry, f.child, other))
  const rebound = f.open([first, second, third, { ...fourth, generation: 2, fingerprint: 'e'.repeat(64) }])
  assert.equal(rebound.watchBatch(admin, f.child.operationId).operationId, f.child.operationId)
  rejectsWithoutWrites(f, () => readLinks(rebound, f.child))
})

for (const [label, mutate] of [
  ['parent snapshot hash mismatch', f => f.inspect.prepare(`
    UPDATE report_watch_batch_retry SET parent_snapshot_hash = ? WHERE operation_id = ?
  `).run('0'.repeat(64), f.child.operationId)],
  ['self link', f => f.inspect.prepare(`
    UPDATE report_watch_batch_retry SET parent_operation_id = ? WHERE operation_id = ?
  `).run(f.child.operationId, f.child.operationId)],
  ['checked_at after child start', f => f.inspect.prepare(`
    UPDATE report_watch_batch_retry SET checked_at = ? WHERE operation_id = ?
  `).run(iso(expires + 31), f.child.operationId)],
  ['child target order differs from the parent', f => {
    const move = f.inspect.prepare(`
      UPDATE report_watch_batch_target SET ordinal = ? WHERE operation_id = ? AND ordinal = ?
    `)
    move.run(2, f.child.operationId, 0)
    move.run(0, f.child.operationId, 1)
    move.run(1, f.child.operationId, 2)
  }],
  ['missing start audit on a sibling', f => f.inspect.prepare(`
    DELETE FROM report_watch_batch_audit WHERE operation_id = ? AND action = 'start'
  `).run(f.older.operationId)],
  ['missing parent read audit at checked_at', f => f.inspect.prepare(`
    DELETE FROM report_watch_batch_audit WHERE operation_id = ? AND recorded_at = ? AND action = 'read'
  `).run(f.root.operationId, iso(expires + 10))],
  ['parent read audit with incorrect count', f => f.inspect.prepare(`
    UPDATE report_watch_batch_audit SET target_count = 2
    WHERE operation_id = ? AND recorded_at = ? AND action = 'read'
  `).run(f.root.operationId, iso(expires + 10))],
  ['missing selected device audit', f => f.inspect.prepare(`
    DELETE FROM report_watch_device_audit WHERE operation_id = ? AND id = ? AND recorded_at = ?
  `).run(f.root.operationId, second.id, iso(expires + 10))],
  ['device audit with incorrect actor', f => {
    const { changes } = f.inspect.prepare(`
      UPDATE report_watch_device_audit SET actor_hash = ?
      WHERE operation_id = ? AND id = ? AND recorded_at = ?
    `).run(actorHash(other), f.root.operationId, second.id, iso(expires + 10))
    assert.equal(changes, 1)
  }],
  ['device audit with incorrect generation', f => f.inspect.prepare(`
    UPDATE report_watch_device_audit SET generation = 2
    WHERE operation_id = ? AND id = ? AND recorded_at = ?
  `).run(f.root.operationId, second.id, iso(expires + 10))],
  ['parent watch finished after checked_at', f => f.inspect.prepare(`
    UPDATE report_watch SET finished_at = ? WHERE operation_id = ?
  `).run(iso(expires + 11), f.root.items[0].watchId)],
  ['parent watch finished before its start', f => f.inspect.prepare(`
    UPDATE report_watch SET finished_at = ? WHERE operation_id = ?
  `).run(iso(-1), f.root.items[0].watchId)],
  ['different watch baseline', f => f.inspect.prepare(`
    UPDATE report_watch SET baseline_sequence = baseline_sequence + 1 WHERE operation_id = ?
  `).run(f.child.items[0].watchId)],
  ['intervening watch on the same binding', f => {
    const { ordinal } = f.inspect.prepare('SELECT ordinal FROM report_watch WHERE operation_id = ?')
      .get(f.child.items[0].watchId)
    f.inspect.prepare('UPDATE report_watch SET ordinal = ordinal + 100 WHERE operation_id = ?')
      .run(f.child.items[0].watchId)
    f.inspect.prepare(`
      INSERT INTO report_watch
      SELECT ?, id, generation, binding, ?, actor_hash, baseline_sequence, 'cancelled', ?, ?, ?, NULL
      FROM report_watch WHERE operation_id = ?
    `).run(ordinal, randomUUID(), iso(expires + 15), iso(2 * expires + 15), iso(expires + 16),
      f.root.items[0].watchId)
  }],
]) {
  test(`links reject ${label} without persisting any writes`, t => {
    const f = fixture(t)
    mutate(f)
    if (label !== 'self link') rejectsWithoutWrites(f, () => readLinks(f.registry, f.root))
    if (label !== 'missing start audit on a sibling') rejectsWithoutWrites(f, () => readLinks(f.registry, f.child))
  })
}

test('failure to save the final linked audit rolls back earlier writes', t => {
  const f = fixture(t, { chain: true })
  // Fail the third write regardless of traversal order.
  f.inspect.exec(`
    CREATE TRIGGER reject_third_link_read BEFORE INSERT ON report_watch_batch_audit
    WHEN NEW.action = 'read' AND (
      SELECT COUNT(*) FROM report_watch_batch_audit WHERE recorded_at = '${iso(2 * expires + 60)}'
    ) = 2
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  f.time(2 * expires + 60)
  rejectsWithoutWrites(f, () => readLinks(f.registry, f.child), {
    name: 'Error', message: 'Report write did not affect one row',
  })
  f.inspect.exec('DROP TRIGGER reject_third_link_read')
  assert.equal(readLinks(f.registry, f.child).links.children[0].operationId, f.leaf.operationId)
})

for (const [label, mutation] of [
  ['deletes', 'DELETE FROM report_watch_batch_audit'],
  ['changes', 'UPDATE report_watch_batch_audit SET target_count = target_count + 1'],
]) {
  test(`linked read rolls back when the final audit ${label} earlier audits`, t => {
    const f = fixture(t, { chain: true })
    f.time(2 * expires + 60)
    f.inspect.exec(`
      CREATE TRIGGER alter_link_audits AFTER INSERT ON report_watch_batch_audit
      WHEN NEW.action = 'read' AND (
        SELECT COUNT(*) FROM report_watch_batch_audit WHERE recorded_at = NEW.recorded_at
      ) = 3
      BEGIN
        ${mutation}
        WHERE recorded_at = NEW.recorded_at AND action = 'read' AND ordinal < NEW.ordinal;
      END;
    `)
    rejectsWithoutWrites(f, () => readLinks(f.registry, f.child), Error)
    f.inspect.exec('DROP TRIGGER alter_link_audits')
    assert.deepEqual(readLinks(f.registry, f.child).links, {
      parent: summary(f.root), children: [summary(f.leaf)],
    })
  })
}
