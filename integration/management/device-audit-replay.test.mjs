import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createDeviceAuditReplay } from './device-audit-replay.mjs'
import { initialAuditHead } from './registry/device-audit-checkpoint.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'

const scope = { organization: 'synthetic-org', id: 'synthetic-device', generation: 1 }
const initial = { next: 1, head: initialAuditHead }
const localFailure = { code: 'local-audit-failure' }

function chain(count) {
  const records = []
  for (let index = 0; index < count; index++) {
    records.push(makeAuditRecord(records.at(-1)?.hash, { summary: [index, 0] }))
  }
  return records
}

function setup(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const store = createDeviceAuditStore(db)
  function collect(key, body) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const response = store.collect(key, body)
      db.exec('COMMIT')
      return response
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  return { collect, store }
}

test('freezes the approved source and sends the exact envelope in batches of at most 32', async t => {
  const { collect, store } = setup(t)
  const approvedRecords = chain(33)
  const expected = structuredClone(approvedRecords)
  const key = { ...scope }
  const calls = []
  const replay = createDeviceAuditReplay({
    scope: key, approvedRecords,
    transport(sentScope, body) {
      assert.deepEqual(sentScope, scope)
      assert.deepEqual(Object.keys(body).sort(), ['first', 'generation', 'id', 'records'])
      assert.equal(body.id, scope.id)
      assert.equal(body.generation, scope.generation)
      assert.throws(() => { body.records[0].summary[0] = 99 }, TypeError)
      calls.push([body.first, body.records.length])
      assert.deepEqual(body.records, expected.slice(body.first - 1, body.first - 1 + 32))
      return collect(sentScope, body)
    },
  })
  key.organization = 'other-org'
  approvedRecords[0].summary[0] = 99
  approvedRecords.length = 0
  const first = replay.step()
  assert.equal(replay.step(), first)
  assert.deepEqual(await first, {
    status: 'pending', checkpoint: { scope, next: 33, head: expected[31].hash },
  })
  assert.equal((await replay.step()).status, 'complete')
  assert.equal((await replay.step()).status, 'complete')
  assert.deepEqual(calls, [[1, 32], [33, 1]])
  assert.deepEqual(store.verify(scope, initial), { next: 34, head: expected[32].hash })
})

test('recovers after unavailability and a dropped ACK on a partial replay', async t => {
  const { collect, store } = setup(t)
  const approvedRecords = chain(34)
  const history = []
  const acknowledgements = []
  collect(scope, { id: scope.id, generation: scope.generation, first: 1, records: approvedRecords.slice(0, 2) })
  const options = {
    scope, approvedRecords,
    transport(key, body) {
      history.push(body)
      if (history.length === 1) throw Object.assign(new Error('Unavailable'), { status: 503 })
      const response = collect(key, body)
      acknowledgements.push(response)
      if (history.length === 2) throw new Error('ACK dropped')
      return response
    },
  }
  const original = createDeviceAuditReplay(options)
  for (let attempt = 0; attempt < 2; attempt++) {
    assert.deepEqual(await original.step(), { status: 'central-delay', checkpoint: { scope, ...initial } })
  }
  assert.deepEqual(store.verify(scope, initial), { next: 33, head: approvedRecords[31].hash })
  const retry = createDeviceAuditReplay({ ...options, checkpoint: structuredClone(original.checkpoint) })
  assert.equal((await retry.step()).status, 'pending')
  assert.deepEqual(history.slice(1), [history[0], history[0]])
  assert.deepEqual(acknowledgements, [
    { accepted: 30, duplicate: 2, next: 33, head: approvedRecords[31].hash },
    { accepted: 0, duplicate: 32, next: 33, head: approvedRecords[31].hash },
  ])
  const restarted = createDeviceAuditReplay({ ...options, checkpoint: structuredClone(retry.checkpoint) })
  assert.equal((await restarted.step()).status, 'complete')
  assert.equal(history[3].first, 33)
  assert.deepEqual(store.verify(scope, initial), { next: 35, head: approvedRecords[33].hash })
})

test('holds the checkpoint on malformed ACKs and accepts a verified ahead duplicate ACK', async t => {
  const { collect } = setup(t)
  const approvedRecords = chain(33)
  const envelope = { id: scope.id, generation: scope.generation }
  collect(scope, { ...envelope, first: 1, records: approvedRecords.slice(0, 32) })
  collect(scope, { ...envelope, first: 33, records: approvedRecords.slice(32) })
  const invalid = [
    { accepted: 1, duplicate: 31 },
    { duplicate: 31 },
    { next: 32 },
    { next: 35 },
    { head: approvedRecords[31].hash },
    { extra: true },
  ]
  const replay = createDeviceAuditReplay({
    scope, approvedRecords,
    transport(key, body) {
      const ack = collect(key, body)
      return invalid.length ? { ...ack, ...invalid.shift() } : ack
    },
  })
  while (invalid.length) {
    assert.deepEqual(await replay.step(), { status: 'central-delay', checkpoint: { scope, ...initial } })
  }
  assert.deepEqual(await replay.step(), {
    status: 'complete', checkpoint: { scope, next: 34, head: approvedRecords[32].hash },
  })
})

test('rejects local chain and scope failures before calling transport', () => {
  const approvedRecords = chain(2)
  const options = { scope, approvedRecords, transport: () => assert.fail('Unexpected delivery') }
  for (const records of [
    Array(1), [approvedRecords[1]], [...approvedRecords].reverse(),
    [{ ...approvedRecords[0], hash: 'f'.repeat(64) }],
    [{ ...approvedRecords[0], extra: true }],
  ]) {
    assert.throws(() => createDeviceAuditReplay({ ...options, approvedRecords: records }), localFailure)
  }
  assert.throws(() => createDeviceAuditReplay({ ...options, scope: { id: scope.id, generation: 1 } }), localFailure)
  const checkpoint = { scope, next: 2, head: approvedRecords[0].hash }
  for (const invalid of [
    { ...checkpoint, scope: { ...scope, organization: 'other-org' } },
    { ...checkpoint, scope: { ...scope, id: 'other-device' } },
    { ...checkpoint, scope: { ...scope, generation: 2 } },
    { ...checkpoint, head: initialAuditHead },
    { ...checkpoint, next: 4 },
  ]) {
    assert.throws(() => createDeviceAuditReplay({ ...options, checkpoint: invalid }), localFailure)
  }
})
