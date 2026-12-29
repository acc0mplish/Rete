import { actorHash, isOperationId } from './receipts.mjs'
import { defaultTransact, loadSnapshot } from './rollout-retain.mjs'
import { requestHash, verifyReceiptRequests, verifyRetryEvidence } from './rollout-evidence.mjs'
import { evaluateRollout, reconcileRolloutResults } from './rollout-results.mjs'
import { fail, isDeviceId } from './validation.mjs'
const invalid = () => fail(400, 'invalid-rollout-retry')
const missing = () => fail(404, 'not-found')
const stale = () => fail(409, 'stale-rollout-retry')
const unavailable = () => fail(503, 'unavailable')
const retryable = new Set(['failed', 'unreported'])
const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const isReason = value => typeof value === 'string' && /^[a-z][a-z-]{0,63}$/.test(value)
const isTimestamp = value => {
  const time = typeof value === 'string' && value.length === 24 ? Date.parse(value) : NaN
  return Number.isFinite(time) && new Date(time).toISOString() === value
}
const isObject = value => value !== null && typeof value === 'object' && [Object.prototype, null].includes(Object.getPrototypeOf(value))
export function reconcileRolloutRetry(db) {
  reconcileRolloutResults(db)
  db.exec(`
    CREATE TABLE IF NOT EXISTS rollout_retry (
      operation_id TEXT PRIMARY KEY, parent_operation_id TEXT NOT NULL REFERENCES rollout_snapshot(operation_id),
      parent_snapshot_hash TEXT NOT NULL, organization_id TEXT NOT NULL, actor_hash TEXT NOT NULL,
      site_id TEXT NOT NULL, group_label TEXT, group_id TEXT, reason TEXT NOT NULL,
      request_hash TEXT NOT NULL, target_count INTEGER NOT NULL CHECK (target_count BETWEEN 1 AND 100),
      created_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rollout_retry_target (
      operation_id TEXT NOT NULL REFERENCES rollout_retry(operation_id),
      ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 99), id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      binding TEXT NOT NULL, watch_id TEXT,
      outcome TEXT NOT NULL CHECK (outcome IN ('failed', 'unreported')), reason TEXT NOT NULL,
      PRIMARY KEY (operation_id, ordinal), UNIQUE (operation_id, id)
    ) STRICT;
  `)
  if (!db.prepare('PRAGMA table_info(rollout_retry_target)').all().some(row => row.name === 'proof')) {
    db.exec('ALTER TABLE rollout_retry_target ADD COLUMN proof TEXT')
  }
}
function parse(parentId, body) {
  if (!isOperationId(parentId) || !isObject(body) || Reflect.ownKeys(body).length !== 4 ||
      !['operationId', 'snapshotHash', 'reason', 'targets'].every(key => Object.hasOwn(body, key)) ||
      !isOperationId(body.operationId) || body.operationId === parentId ||
      !isHash(body.snapshotHash) || !isReason(body.reason) ||
      !Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > 100) invalid()
  const ids = new Set()
  const targets = body.targets.map(target => {
    if (!isObject(target) || Reflect.ownKeys(target).length !== 2 || !Object.hasOwn(target, 'id') ||
        !Object.hasOwn(target, 'generation') || !isDeviceId(target.id) || ids.has(target.id) ||
        !Number.isSafeInteger(target.generation) || target.generation < 1) invalid()
    ids.add(target.id)
    return { id: target.id, generation: target.generation }
  })
  return { operationId: body.operationId, snapshotHash: body.snapshotHash, reason: body.reason, targets }
}
export function loadRetry(db, operationId) {
  try { return readRetry(db, operationId) }
  catch (error) {
    if (error.code === 'ERR_OUT_OF_RANGE') unavailable()
    throw error
  }
}
function readRetry(db, operationId) {
  if (!isOperationId(operationId)) return null
  const retry = db.prepare('SELECT * FROM rollout_retry WHERE operation_id = ?').get(operationId)
  if (!retry) return null
  const targets = db.prepare('SELECT * FROM rollout_retry_target WHERE operation_id = ? ORDER BY ordinal').all(operationId)
  const valid = isOperationId(retry.parent_operation_id) && isHash(retry.parent_snapshot_hash) &&
    isHash(retry.actor_hash) && isHash(retry.request_hash) && isTimestamp(retry.created_at) &&
    retry.target_count >= 1 && retry.target_count <= 100 && targets.length === retry.target_count &&
    targets.every((row, ordinal) => row.ordinal === ordinal && isDeviceId(row.id) &&
      Number.isSafeInteger(row.generation) && row.generation >= 1 &&
      typeof row.binding === 'string' && row.binding.length > 0 &&
      (row.watch_id === null || isOperationId(row.watch_id)) &&
      retryable.has(row.outcome) && isReason(row.reason)) &&
    new Set(targets.map(row => row.id)).size === targets.length
  if (!valid || retry.request_hash !== requestHash(retry.organization_id, {
    operationId, parentOperationId: retry.parent_operation_id, snapshotHash: retry.parent_snapshot_hash,
    actor: retry.actor_hash, reason: retry.reason, createdAt: retry.created_at,
  }, targets) || db.prepare('SELECT 1 FROM rollout_snapshot WHERE operation_id = ?').get(operationId)) unavailable()
  verifyRetryEvidence(db, retry, targets)
  return { retry, targets }
}
function project({ retry, targets }) {
  return { operationId: retry.operation_id, parentOperationId: retry.parent_operation_id,
    snapshotHash: retry.parent_snapshot_hash, reason: retry.reason, createdAt: retry.created_at,
    targetCount: retry.target_count, targets: targets.map(row => ({ id: row.id, generation: row.generation,
      binding: row.binding, watchId: row.watch_id, outcome: row.outcome, reason: row.reason })) }
}
export function createRolloutRetry({ db, organizationId, transact }) {
  reconcileRolloutRetry(db)
  const run = transact ?? (operation => defaultTransact(db, operation))
  const findCurrent = db.prepare(`SELECT i.id, i.generation, a.site, a.binding FROM installation AS i
    JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation WHERE i.id = ? AND i.active = 1`)
  const proofFor = db.prepare('SELECT proof FROM rollout_result WHERE operation_id = ? AND id = ?')
  const usedOperation = db.prepare(`SELECT 1 FROM report_watch_batch WHERE operation_id = ?
    UNION SELECT 1 FROM report_watch_batch_retry WHERE operation_id = ?
    UNION SELECT 1 FROM rollout_snapshot WHERE operation_id = ?`)
  const insertRetry = db.prepare(`INSERT INTO rollout_retry (operation_id, parent_operation_id,
    parent_snapshot_hash, organization_id, actor_hash, site_id, group_label, group_id, reason,
    request_hash, target_count, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const insertTarget = db.prepare(`INSERT INTO rollout_retry_target (operation_id, ordinal, id, generation,
    binding, watch_id, outcome, reason, proof) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  function checkScope(snapshot, targets) {
    for (const target of targets) {
      const current = findCurrent.get(target.id)
      if (!current || current.generation !== target.generation || current.binding !== target.binding || current.site !== snapshot.site_id) missing()
    }
  }
  function selectTargets(targets, selected) {
    let previous = -1
    return selected.map(target => {
      const index = targets.findIndex(row => row.id === target.id)
      if (index < 0 || index <= previous || targets[index].generation !== target.generation) stale()
      previous = index; return targets[index]
    })
  }
  function matchesExisting(loaded, actor, parentId, request, selected) {
    const { retry, targets } = loaded
    return retry.organization_id === organizationId && retry.actor_hash === actor &&
      retry.parent_operation_id === parentId && retry.parent_snapshot_hash === request.snapshotHash &&
      retry.reason === request.reason && retry.target_count === selected.length &&
      targets.every((row, ordinal) => row.id === selected[ordinal].id &&
        row.generation === selected[ordinal].generation)
  }
  return {
    retry(access, parentId, body) {
      return run(() => {
        if (!access.admin) fail(403, 'forbidden')
        const request = parse(parentId, body)
        const actor = actorHash(access.configured)
        const loaded = loadSnapshot(db, parentId)
        if (!loaded || loaded.snapshot.organization_id !== organizationId) missing()
        if (!access.allowed.has(loaded.snapshot.site_id) || loaded.snapshot.actor_hash !== actor) missing()
        if (loaded.snapshot.snapshot_hash !== request.snapshotHash) stale()
        const selectedSnapshot = selectTargets(loaded.targets, request.targets)
        checkScope(loaded.snapshot, loaded.targets)
        const existing = loadRetry(db, request.operationId)
        if (existing) {
          if (!matchesExisting(existing, actor, parentId, request, selectedSnapshot)) stale()
          verifyReceiptRequests(db, parentId)
          return project(existing)
        }
        if (usedOperation.get(request.operationId, request.operationId, request.operationId)) stale()
        const now = new Date().toISOString()
        const result = evaluateRollout(db, parentId, now)
        const items = new Map(result.items.map(item => [item.id, item]))
        const selected = selectedSnapshot.map(target => {
          const item = items.get(target.id)
          if (!item?.evidenceBacked || item.generation !== target.generation ||
              !retryable.has(item.outcome) || item.reason !== request.reason) stale()
          return { id: target.id, generation: target.generation, binding: target.binding,
            watch_id: target.watch_id, outcome: item.outcome, reason: item.reason,
            proof: proofFor.get(parentId, target.id).proof }
        })
        const identity = { operationId: request.operationId, parentOperationId: parentId,
          snapshotHash: request.snapshotHash, actor, reason: request.reason, createdAt: now }
        const hash = requestHash(organizationId, identity, selected)
        const before = totalChanges.get().count
        const args = [request.operationId, parentId, request.snapshotHash, organizationId, actor,
          loaded.snapshot.site_id, loaded.snapshot.group_label, loaded.snapshot.group_id, request.reason,
          hash, selected.length, now]
        if (insertRetry.run(...args).changes !== 1) throw new Error('rollout retry insertion failed')
        for (const [ordinal, row] of selected.entries()) {
          if (insertTarget.run(request.operationId, ordinal, row.id, row.generation, row.binding,
            row.watch_id, row.outcome, row.reason, row.proof).changes !== 1) throw new Error('rollout retry target insertion failed')
        }
        if (totalChanges.get().count - before !== selected.length + 1) throw new Error('rollout retry write mismatch')
        const stored = loadRetry(db, request.operationId), saved = stored?.retry
        const savedFields = saved && [saved.parent_operation_id, saved.parent_snapshot_hash,
          saved.organization_id, saved.actor_hash, saved.site_id, saved.group_label, saved.group_id,
          saved.reason, saved.request_hash, saved.target_count, saved.created_at]
        if (!saved || savedFields.some((value, index) => value !== args[index + 1]))
          throw new Error('stored rollout retry differs from the request')
        return project(stored)
      })
    },
    read(access, operationId) {
      if (!access.admin) fail(403, 'forbidden')
      const loaded = loadRetry(db, operationId)
      if (!loaded || loaded.retry.organization_id !== organizationId) missing()
      if (!access.allowed.has(loaded.retry.site_id)) missing()
      verifyReceiptRequests(db, loaded.retry.parent_operation_id)
      return project(loaded)
    },
    history(access, parentId) {
      if (!access.admin) fail(403, 'forbidden')
      const snapshot = loadSnapshot(db, parentId)
      if (!snapshot || snapshot.snapshot.organization_id !== organizationId) missing()
      if (!access.allowed.has(snapshot.snapshot.site_id)) missing()
      verifyReceiptRequests(db, parentId)
      const ids = db.prepare(`SELECT operation_id FROM rollout_retry WHERE parent_operation_id = ?
        ORDER BY created_at, operation_id`).all(parentId)
      return { operationId: parentId, snapshotHash: snapshot.snapshot.snapshot_hash,
        retries: ids.map(({ operation_id: id }) => project(loadRetry(db, id) ?? unavailable())) }
    },
  }
}
