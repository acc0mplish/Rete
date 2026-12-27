import { reportState } from './bulk-preflight.mjs'
import { isOperationId, snapshotHash } from './receipts.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail, isDeviceId } from './validation.mjs'

const missing = () => fail(404, 'not-found')
const positiveInteger = value => Number.isSafeInteger(value) && value > 0

function timestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN
}

export function parseBatchDevice(params) {
  if (!(params instanceof URLSearchParams) || params.size !== 2) fail(400, 'invalid-query')
  const operationId = params.get('operation')
  const id = params.get('device')
  if (!isOperationId(operationId) || !isDeviceId(id)) fail(400, 'invalid-query')
  return { operationId, id }
}

export function reconcileBatchDevice(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch_device_audit (
      operation_id TEXT NOT NULL REFERENCES report_watch_batch(operation_id),
      actor_hash TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
  `)
}

function validWatch(watch, startedAt) {
  if (!watch || timestamp(watch.expires_at) !== startedAt + 900_000) return false
  const { state, finished_at: finishedAt, sequence } = watch
  if (state === 'waiting') return finishedAt === null && sequence === null
  const finished = timestamp(finishedAt)
  if (state === 'expired') return finished === startedAt + 900_000 && sequence === null
  if (!(finished >= startedAt && finished < startedAt + 900_000)) return false
  if (state === 'received') return typeof sequence === 'bigint' && positiveInteger(Number(sequence))
  return (state === 'cancelled' || state === 'interrupted') && sequence === null
}

function reportStatus(saved, asOf, outage) {
  if (saved.report_suspended) return 'suspended'
  if (outage) return 'outage'
  if (saved.received_at !== null && saved.received_at > asOf) return 'pending'
  return reportState(saved, asOf)
}

export function createBatchDevice(db, outages, reportWatches) {
  const findWatch = db.prepare(`
    SELECT state, expires_at, finished_at, sequence
    FROM report_watch WHERE operation_id = ? AND binding = ?
      AND ordinal BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}
      AND baseline_sequence BETWEEN ${Number.MIN_SAFE_INTEGER} AND ${Number.MAX_SAFE_INTEGER}
  `)
  findWatch.setReadBigInts(true)
  const findOutage = db.prepare('SELECT 1 FROM site_review_outage WHERE site = ? AND active = 1')
  const audit = db.prepare(`
    INSERT INTO report_watch_device_audit (operation_id, actor_hash, id, generation, recorded_at)
    VALUES (?, ?, ?, ?, ?)
  `)

  return (access, batch, rows, target, saved, asOf) => {
    const { id, generation, binding, watch_id: watchId, exclusion } = target
    const startedAt = timestamp(batch.started_at)
    if (!Number.isFinite(startedAt)) missing()

    const lastReportAt = saved.received_at
    const lastSequence = lastReportAt === null ? null : saved.sequence
    if (lastReportAt !== null && (!Number.isFinite(timestamp(lastReportAt)) || !positiveInteger(lastSequence))) {
      missing()
    }

    let fields = { state: exclusion, finishedAt: null, sequence: null }
    if (watchId !== null) {
      if (!isOperationId(watchId)) missing()
      if (!validWatch(findWatch.get(watchId, binding), startedAt)) missing()
      fields = reportWatches.readForBatch(binding, watchId, asOf)
      if (fields.state === 'received' && (lastSequence === null || lastSequence < fields.sequence ||
          (lastSequence === fields.sequence && lastReportAt !== fields.finishedAt))) missing()
    }

    const status = reportStatus(saved, asOf, outages.has(saved.site) || findOutage.get(saved.site))
    requireReportWrite(audit.run(batch.operation_id, batch.actor_hash, id, generation, asOf))
    return {
      scopeRevision: access.revision, operationId: batch.operation_id,
      startedAt: batch.started_at, snapshotHash: snapshotHash(rows), asOf,
      item: { id, generation, watchId, state: fields.state, finishedAt: fields.finishedAt, sequence: fields.sequence },
      status, lastReportAt, lastSequence,
    }
  }
}
