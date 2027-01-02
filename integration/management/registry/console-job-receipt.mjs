import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const revisionPattern = /^[0-9a-f]{64}$/

export function reconcileConsoleJobReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS console_job_receipt (
      ordinal INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL,
      cancel INTEGER NOT NULL CHECK (cancel IN (0, 1)),
      kind TEXT NOT NULL CHECK (
        (cancel = 0 AND kind IN ('recheck', 'retry')) OR
        (cancel = 1 AND kind = 'cancel')
      ),
      actor_hash TEXT NOT NULL,
      parent_operation_id TEXT,
      requested_revision TEXT NOT NULL,
      edit_version TEXT,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL,
      site TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      UNIQUE (operation_id, cancel)
    ) STRICT;
  `)
}

function validBody(body) {
  return body !== null && typeof body === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(body)) &&
    Reflect.ownKeys(body).length === 3 &&
    ['action', 'operationId', 'revision'].every(key => Object.hasOwn(body, key)) &&
    ['start', 'cancel'].includes(body.action) && isOperationId(body.operationId) &&
    typeof body.revision === 'string' && revisionPattern.test(body.revision)
}

export function parseConsoleJob(job, body) {
  if (!validBody(body)) fail(400, 'invalid-watch')
  if (job === null || typeof job !== 'object' || Array.isArray(job) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(job))) {
    fail(400, 'invalid-job')
  }
  const keys = Reflect.ownKeys(job)
  if (!keys.every(key => typeof key === 'string' &&
      ['kind', 'parentOperationId', 'requestedRevision', 'editVersion'].includes(key)) ||
      !['kind', 'parentOperationId', 'requestedRevision'].every(key => Object.hasOwn(job, key))) {
    fail(400, 'invalid-job')
  }
  if (!['recheck', 'retry', 'cancel'].includes(job.kind)) fail(400, 'invalid-job')
  if (body.action === 'cancel' ? job.kind !== 'cancel' : job.kind === 'cancel') {
    fail(400, 'invalid-job')
  }
  if (job.parentOperationId !== null && typeof job.parentOperationId !== 'string') {
    fail(400, 'invalid-job')
  }
  if (typeof job.requestedRevision !== 'string') fail(400, 'invalid-job')
  const hasEditVersion = Object.hasOwn(job, 'editVersion') && job.editVersion !== undefined
  if (hasEditVersion && typeof job.editVersion !== 'string') fail(400, 'invalid-job')
  return Object.freeze({
    kind: job.kind,
    parentOperationId: job.parentOperationId,
    requestedRevision: job.requestedRevision,
    editVersion: hasEditVersion ? job.editVersion : null,
  })
}

const shared = new WeakMap()

function statements(db) {
  const cached = shared.get(db)
  if (cached) return cached
  reconcileConsoleJobReceipts(db)
  const prepared = {
    byKey: db.prepare('SELECT * FROM console_job_receipt WHERE operation_id = ? AND cancel = ?'),
    insert: db.prepare(`
      INSERT INTO console_job_receipt (operation_id, cancel, kind, actor_hash,
        parent_operation_id, requested_revision, edit_version, id, generation,
        binding, site, fingerprint, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
    findLive: db.prepare(`
      SELECT * FROM console_job_receipt
      WHERE operation_id = ? AND cancel = ? AND actor_hash = ? AND id = ?
        AND generation = ? AND binding = ? AND fingerprint = ? AND site = ?
      ORDER BY ordinal DESC LIMIT 1
    `),
  }
  shared.set(db, prepared)
  return prepared
}

function withStatements(db, operation) {
  const cached = statements(db)
  try {
    return operation(cached)
  } catch (error) {
    // A lazily created table rolls back with its enclosing transaction.
    shared.delete(db)
    throw error
  }
}

export function projectConsoleJobReceipt(row) {
  return Object.freeze({
    kind: row.kind,
    parentOperationId: row.parent_operation_id,
    requestedRevision: row.requested_revision,
    recordedAt: row.recorded_at,
    operationId: row.operation_id,
    generation: row.generation,
    siteId: row.site,
    deviceId: row.id,
  })
}

function matches(row, input) {
  return row.operation_id === input.operationId &&
    row.cancel === (input.cancel ? 1 : 0) &&
    row.kind === input.kind &&
    row.actor_hash === input.actor &&
    row.parent_operation_id === input.parentOperationId &&
    row.requested_revision === input.requestedRevision &&
    row.edit_version === input.editVersion &&
    row.id === input.id &&
    row.generation === input.generation &&
    row.binding === input.binding &&
    row.site === input.site &&
    row.fingerprint === input.fingerprint
}

export function recordConsoleJobReceipt(db, input) {
  return withStatements(db, prepared => {
    const cancel = input.cancel ? 1 : 0
    const existing = prepared.byKey.get(input.operationId, cancel)
    if (existing) {
      if (!matches(existing, input)) fail(409, 'receipt-conflict')
      return projectConsoleJobReceipt(existing)
    }
    const inserted = prepared.insert.run(
      input.operationId, cancel, input.kind, input.actor, input.parentOperationId,
      input.requestedRevision, input.editVersion, input.id, input.generation,
      input.binding, input.site, input.fingerprint, input.recordedAt,
    )
    if (inserted.changes !== 1) fail(503, 'unavailable')
    const stored = prepared.byKey.get(input.operationId, cancel)
    if (!stored || !matches(stored, input)) fail(503, 'unavailable')
    return projectConsoleJobReceipt(stored)
  })
}

export function readConsoleJobReceipt(db, input) {
  return withStatements(db, prepared => {
    const row = prepared.findLive.get(
      input.operationId, input.cancel ? 1 : 0, input.actor, input.id,
      input.generation, input.binding, input.fingerprint, input.site,
    )
    return row ? projectConsoleJobReceipt(row) : null
  })
}
