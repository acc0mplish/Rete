import assert from 'node:assert/strict'
import { test } from 'node:test'
import { parseWatchRetry } from './registry/parse-watch-retry.mjs'

const parentId = '00000000-0000-4000-8000-000000000001'
const operationId = '00000000-0000-4000-8000-000000000002'
const watchId = '00000000-0000-4000-8000-000000000003'
const target = Object.freeze({
  id: 'test-device', generation: 1, watchId, state: 'expired', status: 'delayed', lastSequence: 1,
})
const body = Object.freeze({
  operationId, snapshotHash: 'a'.repeat(64), asOf: '2024-02-29T12:00:00.123Z', targets: Object.freeze([target]),
})

function rejects(candidate, parent = parentId) {
  assert.throws(() => parseWatchRetry(parent, candidate), { status: 400, code: 'invalid-watch-batch' })
}

test('returns original evidence and preserves target order for registry comparison', () => {
  const candidate = { ...body, targets: [
    { ...target, id: 'z', state: 'interrupted', status: 'never-reported', lastSequence: null },
    { ...target, id: 'a', state: 'cancelled', status: 'long-unreported', lastSequence: Number.MAX_SAFE_INTEGER },
    target,
  ] }
  assert.equal(parseWatchRetry(parentId, candidate), candidate)
  assert.deepEqual(candidate.targets.map(row => row.id), ['z', 'a', 'test-device'])
})

test('requires exact request and target fields', () => {
  const { asOf, ...withoutTimestamp } = body
  const { lastSequence, ...withoutSequence } = target
  rejects(null)
  rejects([])
  rejects(withoutTimestamp)
  rejects({ ...body, extra: true })
  rejects({ ...body, targets: [withoutSequence] })
  rejects({ ...body, targets: [{ ...target, extra: true }] })
  rejects(Object.create(body))
  rejects({ ...body, targets: [Object.create(target)] })
})

test('requires distinct UUIDv4 operation IDs, lowercase SHA-256 and canonical UTC milliseconds', () => {
  rejects(body, 'invalid')
  rejects(body, operationId)
  rejects({ ...body, operationId: operationId.replace('-4000-', '-5000-') })
  rejects({ ...body, snapshotHash: body.snapshotHash.toUpperCase() })
  rejects({ ...body, snapshotHash: `${body.snapshotHash}\n` })
  for (const asOf of [null, '2024-02-29T12:00:00Z', '2024-02-29T12:00:00.123+00:00', '2024-02-30T12:00:00.123Z']) {
    rejects({ ...body, asOf })
  }
})

test('requires one to 100 unique device targets', () => {
  const targets = Array.from({ length: 100 }, (_, index) => ({ ...target, id: `test-${index}` }))
  const candidate = { ...body, targets }
  assert.equal(parseWatchRetry(parentId, candidate), candidate)
  rejects({ ...body, targets: [...targets, target] })
  rejects({ ...body, targets: [] })
  rejects({ ...body, targets: new Array(1) })
  rejects({ ...body, targets: [target, { ...target, generation: 2 }] })
})

test('requires eligible state, report status, watch UUID and status-dependent sequence', () => {
  for (const update of [
    { id: 'bad id' }, { generation: 0 }, { generation: 1.5 }, { generation: Number.MAX_SAFE_INTEGER + 1 },
    { watchId: watchId.replace('-8000-', '-7000-') }, { state: 'waiting' }, { status: 'healthy' },
    { lastSequence: null }, { lastSequence: '1' }, { lastSequence: 0 },
    { lastSequence: Number.MAX_SAFE_INTEGER + 1 }, { status: 'never-reported', lastSequence: 1 },
  ]) rejects({ ...body, targets: [{ ...target, ...update }] })
})
