import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import test from 'node:test'
import { makeAuditRecord } from './device-audit-fixture.mjs'
import { deviceAuditHash, validateDeviceAuditRecord } from './device-audit-record.mjs'

const invalid = { status: 400, code: 'invalid-audit', message: 'invalid-audit' }

test('matches the PRD-3 canonical preimage with an empty summary', () => {
  const record = Object.freeze(makeAuditRecord())
  const preimage = '00'.repeat(32) +
    '881a6553f10000687465726d696e616c18ff50' + '11'.repeat(16) +
    '50' + '22'.repeat(16) + '405820' + '00'.repeat(32)
  assert.equal(deviceAuditHash(record), createHash('sha256').update(preimage, 'hex').digest('hex'))
  assert.equal(validateDeviceAuditRecord(record), record)
})

test('wraps the canonical summary in a byte string and hashes previous twice', () => {
  const previous = 'ab'.repeat(32)
  const record = makeAuditRecord(previous, {
    timestamp: 65_536, event: 8, reason: 14, summary: [24, Number.MAX_SAFE_INTEGER],
  })
  const preimage = previous +
    '881a0001000008687465726d696e616c0e50' + '11'.repeat(16) +
    '50' + '22'.repeat(16) + '4c8218181b001fffffffffffff5820' + previous
  assert.equal(record.hash, createHash('sha256').update(preimage, 'hex').digest('hex'))
  assert.equal(validateDeviceAuditRecord(record), record)
})

test('accepts local metadata and registered branding failures', () => {
  for (const event of [3, 4, 5, 6]) {
    const record = makeAuditRecord(undefined, {
      event, module: '', peer: '0'.repeat(32), session: '0'.repeat(32),
    })
    assert.equal(validateDeviceAuditRecord(record), record)
  }
  for (const reason of [6, 7]) {
    const record = makeAuditRecord(undefined, { event: 7, module: 'ui.branding', reason })
    assert.equal(validateDeviceAuditRecord(record), record)
  }
})

test('rejects shape deviations without reading accessors', () => {
  const record = makeAuditRecord()
  const { hash, ...missingHash } = record
  const accessor = { ...record, get module() { assert.fail('getter must not run') } }
  const hidden = Object.defineProperty({ ...record }, 'raw', { value: 'synthetic' })
  const inherited = Object.assign(Object.create({ hash }), missingHash)
  for (const candidate of [
    null, [], missingHash, { ...record, raw: 'synthetic' },
    { ...record, [Symbol('extra')]: true }, accessor, hidden, inherited,
  ]) {
    assert.throws(() => validateDeviceAuditRecord(candidate), invalid)
  }
})

test('rejects unsupported field values and encodings', () => {
  const record = makeAuditRecord()
  const invalidFields = [
    { timestamp: -1 }, { timestamp: 1.5 }, { timestamp: '1700000000' },
    { timestamp: Number.MAX_SAFE_INTEGER + 1 },
    { event: 10 }, { event: '0' }, { event: Symbol('event') },
    { module: 'custom.module' }, { module: '' }, { reason: 0 }, { reason: 15 },
    { peer: 'AB'.repeat(16) }, { session: '00'.repeat(15) + '0\n' },
    { previous: Buffer.alloc(32) }, { hash: record.hash.toUpperCase() },
    { summary: '821801' }, { summary: { bytes: 1, seconds: 2 } },
    { summary: [1] }, { summary: [1, ,] }, { summary: [1, 2, 3] },
    { summary: [-1, 0] }, { summary: [0, Number.MAX_SAFE_INTEGER + 1] },
    { summary: Object.assign([1, 2], { raw: 'synthetic' }) },
  ]
  for (const overrides of invalidFields) {
    assert.throws(() => validateDeviceAuditRecord({ ...record, ...overrides }), invalid)
  }
  for (const summary of ['821801', [1, ,], Buffer.of(0x82, 1, 2)]) {
    assert.throws(() => deviceAuditHash({ ...record, summary }), invalid)
  }
})

test('rejects matching hashes for invalid local or branding metadata', () => {
  const local = { event: 4, peer: '0'.repeat(32), session: '0'.repeat(32) }
  for (const overrides of [
    { ...local, peer: '11'.repeat(16) },
    { ...local, session: '22'.repeat(16) },
    { ...local, summary: [0, 0] },
    { event: 7, reason: 6 },
    { event: 7, module: 'ui.branding', reason: 255 },
  ]) {
    assert.throws(() => validateDeviceAuditRecord(makeAuditRecord(undefined, overrides)), invalid)
  }
})

test('rejects canonical fields with stale or replaced hashes', () => {
  const record = makeAuditRecord()
  assert.throws(() => validateDeviceAuditRecord({ ...record, timestamp: record.timestamp + 1 }), invalid)
  assert.throws(() => validateDeviceAuditRecord({ ...record, previous: 'ab'.repeat(32) }), invalid)
  assert.throws(() => validateDeviceAuditRecord({ ...record, hash: 'f'.repeat(64) }), invalid)
})
