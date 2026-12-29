import { deviceAuditHash } from './device-audit-record.mjs'

export function makeAuditRecord(previous = '0'.repeat(64), overrides = {}) {
  const record = {
    timestamp: 1_700_000_000,
    event: 0,
    module: 'terminal',
    reason: 255,
    peer: '11'.repeat(16),
    session: '22'.repeat(16),
    summary: null,
    previous,
    ...overrides,
  }
  if (!Object.hasOwn(record, 'hash')) record.hash = deviceAuditHash(record)
  return record
}
