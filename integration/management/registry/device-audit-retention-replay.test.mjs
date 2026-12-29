import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createDeviceAuditCheckpoints } from '../device-audit-checkpoints.mjs'
import { createDeviceAuditReplay } from '../device-audit-replay.mjs'
import { initialAuditHead } from './device-audit-checkpoint.mjs'
import { makeAuditRecord } from './device-audit-fixture.mjs'
import { createDeviceAuditStore } from './device-audit-store.mjs'

const scope = { organization: 'synthetic-org', id: 'synthetic-device', generation: 1 }
const conflict = { status: 409, code: 'audit-conflict' }

function setup(t) {
  const db = new DatabaseSync(':memory:')
  const witness = new DatabaseSync(':memory:')
  t.after(() => db.close())
  t.after(() => witness.close())
  let now = 0
  const store = createDeviceAuditStore(db, { now: () => now })
  const checkpoints = createDeviceAuditCheckpoints(witness, db, { now: () => now })
  const records = []
  for (let index = 0; index < 80; index++) {
    records.push(makeAuditRecord(records.at(-1)?.hash, { summary: [index, 0] }))
  }
  function collect(key, body) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const ack = store.collect(key, body)
      db.exec('COMMIT')
      return ack
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function expire(count) {
    const checkpoint = checkpoints.record(scope)
    assert.deepEqual(checkpoint, { next: count + 1, head: records[count - 1].hash })
    now = 86_400_000
    assert.deepEqual(checkpoints.expire(scope, { days: 1 }), {
      expired: count, anchor: checkpoint, ...checkpoint,
    })
    return checkpoint
  }
  const history = () => witness.prepare('SELECT next, head FROM device_audit_checkpoints ORDER BY next')
    .all().map(row => ({ ...row }))
  const changes = () => db.prepare('SELECT total_changes() AS count').get().count
  return { db, store, records, collect, expire, checkpoints, history, changes }
}

test('lost ACK survives independent checkpoint and expiry without restoring the first 32 events', async t => {
  const { db, store, records, collect, expire, checkpoints, history, changes } = setup(t)
  const attempts = []
  const replay = createDeviceAuditReplay({
    scope, approvedRecords: records,
    transport(key, body) {
      const ack = collect(key, body)
      attempts.push([body.first, ack])
      if (attempts.length === 1) throw new Error('ACK dropped after commit')
      return ack
    },
  })
  assert.deepEqual(await replay.step(), {
    status: 'central-delay', checkpoint: { scope, next: 1, head: initialAuditHead },
  })
  const boundary = expire(32)
  const before = changes()
  assert.deepEqual(await replay.step(), { status: 'pending', checkpoint: { scope, ...boundary } })
  assert.equal(changes(), before)
  assert.deepEqual(checkpoints.record(scope), boundary)
  assert.deepEqual(history(), [boundary])
  const middle = { next: 65, head: records[63].hash }
  const tip = { next: 81, head: records[79].hash }
  assert.deepEqual(await replay.step(), { status: 'pending', checkpoint: { scope, ...middle } })
  assert.deepEqual(await replay.step(), { status: 'complete', checkpoint: { scope, ...tip } })
  assert.deepEqual(attempts, [
    [1, { accepted: 32, duplicate: 0, ...boundary }],
    [1, { accepted: 0, duplicate: 32, ...boundary }],
    [33, { accepted: 32, duplicate: 0, ...middle }],
    [65, { accepted: 16, duplicate: 0, ...tip }],
  ])
  assert.deepEqual(store.verify(scope, boundary), tip)
  assert.deepEqual(checkpoints.record(scope), tip)
  assert.deepEqual(history(), [boundary, tip])
  const retained = db.prepare('SELECT sequence, record FROM device_audit_records ORDER BY sequence').all()
  assert.deepEqual(retained.map(row => [row.sequence, JSON.parse(row.record)]),
    records.slice(32).map((record, index) => [33 + index, record]))
})

test('lost second ACK replays 33..64 at the expired boundary and continues at 65', async t => {
  const { records, collect, expire, changes } = setup(t)
  const attempts = []
  const replay = createDeviceAuditReplay({
    scope, approvedRecords: records,
    transport(key, body) {
      const ack = collect(key, body)
      attempts.push([body.first, ack.accepted, ack.duplicate])
      if (attempts.length === 2) throw new Error('ACK dropped after commit')
      return ack
    },
  })
  const first = { scope, next: 33, head: records[31].hash }
  assert.deepEqual(await replay.step(), { status: 'pending', checkpoint: first })
  assert.deepEqual(await replay.step(), { status: 'central-delay', checkpoint: first })
  const boundary = expire(64)
  const before = changes()
  assert.deepEqual(await replay.step(), { status: 'pending', checkpoint: { scope, ...boundary } })
  assert.equal(changes(), before)
  assert.deepEqual(await replay.step(), {
    status: 'complete', checkpoint: { scope, next: 81, head: records[79].hash },
  })
  assert.deepEqual(attempts, [[1, 32, 0], [33, 32, 0], [33, 0, 32], [65, 16, 0]])
})

for (const count of [16, 36]) {
  test(`restart with a growing queue retries across expired record ${count} after lost ACK`, async t => {
    const { records, collect, expire, store, db } = setup(t)
    const first = count === 16 ? 1 : 33
    const replay = createDeviceAuditReplay({
      scope, approvedRecords: records.slice(0, count),
      transport(key, body) {
        const ack = collect(key, body)
        if (body.first === first) throw new Error('ACK dropped after commit')
        return ack
      },
    })
    if (first === 33) assert.equal((await replay.step()).status, 'pending')
    const checkpoint = { scope, next: first, head: first === 1 ? initialAuditHead : records[31].hash }
    assert.deepEqual(await replay.step(), { status: 'central-delay', checkpoint })
    const boundary = expire(count)
    let ack
    const restarted = createDeviceAuditReplay({
      scope, approvedRecords: records, checkpoint: replay.checkpoint,
      transport(key, body) {
        ack = collect(key, body)
        return ack
      },
    })
    const tip = { next: first + 32, head: records[first + 30].hash }
    assert.deepEqual(await restarted.step(), { status: 'pending', checkpoint: { scope, ...tip } })
    const duplicate = boundary.next - first
    assert.deepEqual(ack, { accepted: 32 - duplicate, duplicate, ...tip })
    assert.deepEqual(store.verify(scope, boundary), tip)
    assert.equal(db.prepare('SELECT MIN(sequence) AS first FROM device_audit_records').get().first, boundary.next)
  })
}

test('expiry accepts proven overlaps and rejects short or broken retries atomically', t => {
  const { records, collect, expire, changes, history, store } = setup(t)
  const send = (first, batch) => collect(scope, {
    id: scope.id, generation: scope.generation, first, records: batch,
  })
  const [a, b, c, d, e] = records
  send(1, [a, b, c])
  const boundary = expire(3)
  const before = changes()
  assert.throws(() => send(1, [a, b]), conflict)
  assert.deepEqual(send(2, [b, c]), { accepted: 0, duplicate: 2, ...boundary })
  assert.throws(() => send(2, [b]), conflict)
  const fork = makeAuditRecord(b.hash)
  assert.throws(() => send(2, [b, fork, makeAuditRecord(fork.hash)]), conflict)
  assert.throws(() => send(2, [b, makeAuditRecord(b.hash)]), conflict)
  assert.throws(() => send(2, [makeAuditRecord(a.hash), c]), conflict)
  assert.throws(() => send(1, [a, makeAuditRecord(a.hash), c, d]), conflict)
  assert.throws(() => send(1, [a, b, c, d, makeAuditRecord(c.hash)]), conflict)
  assert.throws(() => send(1, [a, b, makeAuditRecord(b.hash)]), conflict)
  assert.throws(() => send(1, [a, makeAuditRecord(a.hash), c]), conflict)
  assert.throws(() => send(1, [a, { ...b, timestamp: 0 }, c]), { status: 400, code: 'invalid-audit' })
  assert.equal(changes(), before)
  assert.deepEqual(store.verify(scope, boundary), boundary)
  const tip = { next: 5, head: d.hash }
  assert.deepEqual(send(2, [b, c, d]), { accepted: 1, duplicate: 2, ...tip })
  const after = changes()
  const other = makeAuditRecord(c.hash)
  assert.throws(() => send(2, [b, c, other, makeAuditRecord(other.hash)]), conflict)
  assert.throws(() => send(2, [b, c, d, e, makeAuditRecord(d.hash)]), conflict)
  assert.equal(changes(), after)
  assert.deepEqual(store.verify(scope, boundary), tip)
  assert.deepEqual(send(1, [a, b, c, d, e]), { accepted: 1, duplicate: 4, next: 6, head: e.hash })
  assert.deepEqual(history(), [boundary])
})
