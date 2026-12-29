import { createHash } from 'node:crypto'
import { fail } from './validation.mjs'

export const holdDigest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const unavailable = () => fail(503, 'unavailable')
export const isDigest = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/u.test(value)
export const isCount = value => Number.isSafeInteger(value) && value >= 0

const fields = ['actorHash', 'action', 'approved', 'proofs', 'codes', 'changedAt', 'revision']

function isTimestamp(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/u.test(value)) return false
  const date = new Date(value)
  return Number.isFinite(date.getTime()) && date.toISOString() === value
}

export function eventValues(event, sequence) {
  if (!event || Reflect.ownKeys(event).length !== fields.length ||
      !fields.every(field => Object.hasOwn(event, field))) unavailable()
  const values = fields.map(field => event[field])
  const [actorHash, action, approved, proofs, codes, changedAt, revision] = values
  if (action !== (sequence % 2 ? 'pause' : 'resume') ||
      ![approved, proofs, codes].every(isCount) ||
      !isDigest(actorHash) || !isDigest(revision) || !isTimestamp(changedAt)) unavailable()
  return values
}

export const emptyLedger = organizationId => holdDigest(['enrollment-hold-ledger', organizationId])
export const appendDigest = (previous, sequence, values) => holdDigest([previous, sequence, values])

export const auditSchema = `
  CREATE TABLE enrollment_hold_audit (
    sequence INTEGER PRIMARY KEY CHECK (sequence > 0),
    organization_id TEXT NOT NULL,
    actor_hash TEXT NOT NULL,
    action TEXT NOT NULL CHECK (action IN ('pause', 'resume')),
    approved INTEGER NOT NULL,
    proofs INTEGER NOT NULL,
    codes INTEGER NOT NULL,
    changed_at TEXT NOT NULL,
    revision TEXT NOT NULL
  ) STRICT;
`

export function replayAudit(db, organizationId, head) {
  const rows = db.prepare(`
    SELECT sequence, organization_id, actor_hash AS actorHash, action, approved, proofs, codes,
           changed_at AS changedAt, revision
    FROM enrollment_hold_audit ORDER BY sequence
  `)
  let sequence = 0
  let digest = emptyLedger(organizationId)
  let changedAt = null
  for (const { sequence: ordinal, organization_id, ...event } of rows.iterate()) {
    if (organization_id !== organizationId || ordinal !== ++sequence || sequence > head.sequence) unavailable()
    digest = appendDigest(digest, sequence, eventValues(event, sequence))
    changedAt = event.changedAt
  }
  if (sequence !== head.sequence || changedAt !== head.changed_at || digest !== head.audit_digest) unavailable()
}
