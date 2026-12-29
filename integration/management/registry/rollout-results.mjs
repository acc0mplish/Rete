import { classifyRollout, prepareRolloutEvidence, verifyReceiptRequests } from './rollout-evidence.mjs'
export { verifyReceiptRequests }
import { isOperationId } from './receipts.mjs'
import { defaultTransact, loadSnapshot, reconcileRolloutRetain } from './rollout-retain.mjs'
import { fail } from './validation.mjs'
const missing = () => fail(404, 'not-found')
const unavailable = () => fail(503, 'unavailable')
const outcomes = Object.freeze(['waiting', 'in-progress', 'failed', 'unreported', 'checking', 'success'])
const isTimestamp = value => {
  const time = typeof value === 'string' && value.length === 24 ? Date.parse(value) : NaN
  return Number.isFinite(time) && new Date(time).toISOString() === value
}
export function reconcileRolloutResults(db) {
  reconcileRolloutRetain(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS rollout_receipt (
      operation_id TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL, binding TEXT NOT NULL,
      watch_id TEXT NOT NULL, attempt INTEGER NOT NULL CHECK (attempt BETWEEN 0 AND 3),
      sequence INTEGER NOT NULL CHECK (sequence > 0), received_at TEXT NOT NULL, request_id TEXT,
      PRIMARY KEY (operation_id, id, generation, attempt)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rollout_result (
      operation_id TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('waiting','in-progress','failed','unreported','checking','success')),
      reason TEXT, attempt INTEGER, sequence INTEGER, received_at TEXT, evidence_at TEXT NOT NULL,
      PRIMARY KEY (operation_id, id)
    ) STRICT;
  `)
  if (!db.prepare('PRAGMA table_info(rollout_result)').all().some(row => row.name === 'proof')) {
    db.exec('ALTER TABLE rollout_result ADD COLUMN proof TEXT')
  }
  verifyReceiptRequests(db)
}
export function aggregateOutcomes(items) {
  const counts = { waiting: 0, 'in-progress': 0, failed: 0, unreported: 0, checking: 0, success: 0, total: 0 }
  for (const item of items) {
    if (item?.evidenceBacked !== true || !outcomes.includes(item.outcome)) continue
    counts[item.outcome]++
    counts.total++
  }
  return counts
}
export function evaluateRollout(db, operationId, now = new Date().toISOString()) {
  const loaded = loadSnapshot(db, operationId)
  if (!loaded) missing()
  if (!isTimestamp(now)) fail(400, 'invalid-rollout')
  verifyReceiptRequests(db, operationId)
  const { snapshot, targets } = loaded
  const evidence = prepareRolloutEvidence(db)
  const findResult = db.prepare('SELECT * FROM rollout_result WHERE operation_id = ? AND id = ?')
  const findReceipt = db.prepare(
    'SELECT * FROM rollout_receipt WHERE operation_id = ? AND id = ? AND generation = ? AND attempt = ?')
  const insertReceipt = db.prepare(`INSERT INTO rollout_receipt (operation_id, id, generation, binding, watch_id,
    attempt, sequence, received_at, request_id) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const insertResult = db.prepare(`INSERT INTO rollout_result (operation_id, id, generation, outcome, reason,
    attempt, sequence, received_at, evidence_at, proof) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(operation_id, id) DO UPDATE SET generation = excluded.generation, outcome = excluded.outcome,
      reason = excluded.reason, attempt = excluded.attempt, sequence = excluded.sequence,
      received_at = excluded.received_at, evidence_at = excluded.evidence_at, proof = excluded.proof
    WHERE rollout_result.outcome <> 'success'`)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  function persist(target, outcome, requestId, stored) {
    const success = stored?.outcome === 'success'
    if (success && now < stored.received_at) return
    if (success && (stored.generation !== target.generation || stored.reason !== null ||
        outcome.outcome !== 'success' || stored.attempt !== outcome.attempt ||
        stored.sequence !== outcome.sequence || stored.received_at !== outcome.receivedAt)) unavailable()
    if (outcome.outcome === 'success') {
      const key = [operationId, target.id, target.generation]
      let receipt = findReceipt.get(...key, outcome.attempt)
      if (!receipt && !success) {
        const before = totalChanges.get().count
        const written = insertReceipt.run(...key, target.binding, target.watch_id,
          outcome.attempt, outcome.sequence, outcome.receivedAt, requestId)
        if (written.changes !== 1 || totalChanges.get().count - before !== 1) throw new Error('rollout receipt write mismatch')
        receipt = findReceipt.get(...key, outcome.attempt)
      }
      if (!receipt || receipt.binding !== target.binding || receipt.watch_id !== target.watch_id ||
          receipt.sequence !== outcome.sequence || receipt.received_at !== outcome.receivedAt ||
          receipt.request_id !== requestId) unavailable()
      if (success) return
    }
    const before = totalChanges.get().count
    const written = insertResult.run(operationId, target.id, target.generation, outcome.outcome, outcome.reason,
      outcome.attempt, outcome.sequence, outcome.receivedAt, now, outcome.evidenceBacked ? evidence.pin(target.watch_id) : null)
    if (written.changes !== 1) throw new Error('rollout result write failed')
    if (totalChanges.get().count - before !== 1) throw new Error('rollout result write mismatch')
    const saved = findResult.get(operationId, target.id)
    if (!saved || saved.outcome !== outcome.outcome || saved.reason !== outcome.reason ||
        saved.generation !== target.generation) throw new Error('stored rollout result differs from evidence')
  }
  const items = targets.map(target => {
    const stored = findResult.get(operationId, target.id)
    const { requestId = null, ...result } = classifyRollout(evidence, snapshot, target, now)
    persist(target, result, requestId, stored)
    return result
  })
  const counts = aggregateOutcomes(items)
  return {
    operationId: snapshot.operation_id, siteId: snapshot.site_id, group: snapshot.group_label,
    groupId: snapshot.group_id, cutoffAt: snapshot.cutoff_at, snapshotHash: snapshot.snapshot_hash,
    asOf: now, total: items.length, counts, unbacked: items.length - counts.total, items,
  }
}
export function createRolloutResults({ db, organizationId, transact }) {
  reconcileRolloutResults(db)
  const run = transact ?? (operation => defaultTransact(db, operation))
  function authorized(access, operationId, now) {
    if (!access.admin) fail(403, 'forbidden')
    if (!isOperationId(operationId)) missing()
    const loaded = loadSnapshot(db, operationId)
    if (!loaded || loaded.snapshot.organization_id !== organizationId) missing()
    if (!access.allowed.has(loaded.snapshot.site_id)) missing()
    return { ...evaluateRollout(db, operationId, now), scopeRevision: access.revision }
  }
  return {
    collect: (access, operationId, now) => run(() => authorized(access, operationId, now)),
    read: (access, operationId, now) => run(() => authorized(access, operationId, now)),
  }
}
