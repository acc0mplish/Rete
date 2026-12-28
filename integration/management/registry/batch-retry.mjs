import { createHash } from 'node:crypto'
import { reportState } from './bulk-preflight.mjs'
import { parseWatchRetry } from './parse-watch-retry.mjs'
import { actorHash, isOperationId, snapshotHash } from './receipts.mjs'
import { createRetryLeaseCheck } from './retry-lease.mjs'
import { fail } from './validation.mjs'

const stale = () => fail(409, 'stale-watch-batch')

export function reconcileBatchRetry(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch_batch_retry (
      operation_id TEXT PRIMARY KEY REFERENCES report_watch_batch(operation_id),
      parent_operation_id TEXT NOT NULL REFERENCES report_watch_batch(operation_id),
      parent_snapshot_hash TEXT NOT NULL,
      checked_at TEXT NOT NULL
    ) STRICT;
  `)
}

function requestHash(parentId, { operationId, snapshotHash: hash, asOf, targets }) {
  const selected = targets.map(({ id, generation, watchId, state, status, lastSequence }) =>
    [id, generation, watchId, state, status, lastSequence])
  return createHash('sha256')
    .update(JSON.stringify(['retry', parentId, operationId, hash, asOf, selected])).digest('hex')
}

function selectTargets(rows, targets) {
  let previous = -1
  return targets.map(target => {
    const ordinal = rows.findIndex(row => row.id === target.id)
    if (ordinal <= previous) stale()
    const row = rows[ordinal]
    if (row.generation !== target.generation || row.watch_id !== target.watchId) stale()
    previous = ordinal
    return row
  })
}

function matchesChild(rows, selected) {
  return rows.length === selected.length && rows.every((row, index) => {
    const parent = selected[index]
    return row.id === parent.id && row.generation === parent.generation &&
      row.binding === parent.binding && row.exclusion === null &&
      isOperationId(row.watch_id) && row.watch_id !== parent.watch_id
  })
}

export function createBatchRetry({
  db, writes, transact, administrator, find, authorize, current, readDevice, create, recordAudit, readAndAudit, result,
}) {
  // The device audit table is created after reconcileBatchRetry.
  db.exec(`
    CREATE INDEX IF NOT EXISTS report_watch_batch_audit_retry_read
      ON report_watch_batch_audit (operation_id, actor_hash, recorded_at, target_count) WHERE action = 'read';
    CREATE INDEX IF NOT EXISTS report_watch_device_audit_retry_read
      ON report_watch_device_audit (operation_id, actor_hash, recorded_at, id, generation);
  `)
  const findLink = db.prepare('SELECT * FROM report_watch_batch_retry WHERE operation_id = ?')
  const insertLink = writes.prepare('report_watch_batch_retry', [
    'operation_id', 'parent_operation_id', 'parent_snapshot_hash', 'checked_at',
  ])
  const parentRead = db.prepare(`
    SELECT 1 FROM report_watch_batch_audit
    WHERE operation_id = ? AND actor_hash = ? AND recorded_at = ? AND action = 'read' AND target_count = ?
    LIMIT 1
  `)
  const deviceRead = db.prepare(`
    SELECT 1 FROM report_watch_device_audit
    WHERE operation_id = ? AND actor_hash = ? AND recorded_at = ? AND id = ? AND generation = ?
    LIMIT 1
  `)
  const latest = db.prepare(`
    SELECT operation_id, baseline_sequence FROM report_watch WHERE binding = ? ORDER BY ordinal DESC LIMIT 1
  `)
  const checkRetryLease = createRetryLeaseCheck(db)

  function matchesLink(operationId, parentId, { snapshotHash: hash, asOf }) {
    const link = findLink.get(operationId)
    return link?.parent_operation_id === parentId && link.parent_snapshot_hash === hash && link.checked_at === asOf
  }

  return {
    isRetry: operationId => Boolean(findLink.get(operationId)),
    retryWatchBatch(member, parentId, body) {
      return transact(() => {
        const access = administrator(member)
        const request = parseWatchRetry(parentId, body)
        const { operationId, snapshotHash: hash, asOf, targets } = request
        const actor = actorHash(access.configured)
        const now = new Date().toISOString()
        const parent = find.get(parentId)
        const parentRows = authorize(access, parent, actor)
        const existing = find.get(operationId)
        const existingRows = existing && authorize(access, existing, actor)
        if (snapshotHash(parentRows) !== hash) stale()
        const selected = selectTargets(parentRows, targets)
        const digest = requestHash(parentId, request)

        if (existing) {
          if (existing.request_hash !== digest || !matchesLink(operationId, parentId, request) ||
              !matchesChild(existingRows, selected)) stale()
          return readAndAudit(access, existing, existingRows, now, 'replay')
        }

        const age = Date.parse(now) - Date.parse(asOf)
        if (age < 0 || age > 120_000 || !parentRead.get(parentId, actor, asOf, parentRows.length)) stale()
        const saved = selected.map((row, index) => {
          const target = targets[index]
          const bound = current(access, row.id)
          let watch
          try {
            watch = latest.get(row.binding)
          } catch (error) {
            if (error.code === 'ERR_OUT_OF_RANGE') stale()
            throw error
          }
          if (!deviceRead.get(parentId, actor, asOf, row.id, row.generation) ||
              watch?.operation_id !== row.watch_id || watch.baseline_sequence !== bound.sequence) stale()
          const { item, status, lastReportAt, lastSequence } = readDevice(access, parent, hash, row, bound, now)
          if (item.state !== target.state || item.finishedAt === null || item.finishedAt > asOf ||
              status !== target.status || reportState(bound, asOf) !== target.status ||
              lastSequence !== target.lastSequence ||
              (lastReportAt !== null && lastReportAt > item.finishedAt)) stale()
          checkRetryLease(row, now, item.finishedAt, watch.baseline_sequence)
          return bound
        })

        const { batch, rows } = create(operationId, actor, digest, now, saved)
        if (rows.some(row => row.exclusion !== null)) stale()
        const expiresAt = new Date(Date.parse(now) + 900_000).toISOString()
        if (!matchesChild(rows, selected) || rows.some(row => row.state !== 'waiting' || row.expires_at !== expiresAt)) {
          throw new Error('Stored retry watches differ from the requested waiting watches')
        }
        insertLink(operationId, parentId, hash, asOf)
        if (!matchesLink(operationId, parentId, request)) throw new Error('Stored watch batch retry differs from the request')
        recordAudit(parent, now, 'read', parentRows.length)
        return result(access, batch, rows, now)
      })
    },
  }
}
