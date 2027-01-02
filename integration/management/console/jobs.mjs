import { createHash } from 'node:crypto'
import { actorHash, isOperationId } from '../registry/receipts.mjs'
import { isDeviceId } from '../registry/validation.mjs'
import { RequestError } from '../server/http.mjs'

// Console device jobs are truthful report watches over the existing registry:
// starting or retrying waits for the device's next accepted report. It never
// executes or previews a live preflight on the host.
const HEX64 = /^[0-9a-f]{64}$/
const KEBAB = /^[a-z0-9]+(?:-[a-z0-9]+)*$/
const WATCH_STATES = new Set(['waiting', 'received', 'cancelled', 'expired', 'interrupted'])
const FAILED_STATES = new Set(['cancelled', 'expired', 'interrupted'])
const ATTEMPT_STATES = new Set(['leased', 'started', 'expired', 'closed', 'checking', 'received'])
const RECEIPT_KINDS = new Set(['recheck', 'retry', 'cancel'])
const PREFLIGHT_KEYS = [
  'arch', 'requiredMiB', 'space', 'receivedAt', 'screen', 'input', 'install', 'service', 'tray', 'session',
  'capture', 'capturePath',
]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value))
}

function hasExactKeys(value, keys) {
  return isPlainObject(value) &&
    Reflect.ownKeys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key))
}

function hasExactOrEditVersionKeys(value, keys) {
  return hasExactKeys(value, keys) || hasExactKeys(value, [...keys, 'editVersion'])
}

function parseOptionalEditVersion(payload) {
  if (!Object.hasOwn(payload, 'editVersion')) return null
  if (typeof payload.editVersion !== 'string' || !HEX64.test(payload.editVersion)) invalid()
  return payload.editVersion
}

function invalid() {
  throw new RequestError(400, 'invalid-job')
}

function isTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const parsed = Date.parse(value)
  return Number.isFinite(parsed) && new Date(parsed).toISOString() === value
}

function parseRead(payload) {
  if (!hasExactKeys(payload, ['deviceId']) || !isDeviceId(payload.deviceId)) invalid()
  return { deviceId: payload.deviceId }
}

function parseCommand(payload, allowEditVersion = false) {
  const keys = ['deviceId', 'generation', 'revision', 'operationId']
  const validKeys = allowEditVersion
    ? hasExactOrEditVersionKeys(payload, keys)
    : hasExactKeys(payload, keys)
  if (!validKeys ||
      !isDeviceId(payload.deviceId) ||
      !Number.isSafeInteger(payload.generation) || payload.generation < 1 ||
      typeof payload.revision !== 'string' || !HEX64.test(payload.revision) ||
      !isOperationId(payload.operationId)) invalid()
  const parsed = {
    deviceId: payload.deviceId,
    generation: payload.generation,
    revision: payload.revision,
    operationId: payload.operationId,
  }
  if (allowEditVersion) {
    const editVersion = parseOptionalEditVersion(payload)
    if (editVersion !== null) parsed.editVersion = editVersion
  }
  return parsed
}

function parseRetry(payload) {
  if (!hasExactOrEditVersionKeys(
    payload, ['deviceId', 'generation', 'revision', 'operationId', 'parentOperationId'],
  ) ||
      !isDeviceId(payload.deviceId) ||
      !Number.isSafeInteger(payload.generation) || payload.generation < 1 ||
      typeof payload.revision !== 'string' || !HEX64.test(payload.revision) ||
      !isOperationId(payload.operationId) || !isOperationId(payload.parentOperationId) ||
      payload.operationId === payload.parentOperationId) invalid()
  const parsed = {
    deviceId: payload.deviceId,
    generation: payload.generation,
    revision: payload.revision,
    operationId: payload.operationId,
    parentOperationId: payload.parentOperationId,
  }
  const editVersion = parseOptionalEditVersion(payload)
  if (editVersion !== null) parsed.editVersion = editVersion
  return parsed
}

function callRegistry(operation) {
  try {
    return operation()
  } catch (error) {
    if (error instanceof RequestError) throw error
    if (error && Number.isInteger(error.status) && typeof error.code === 'string' && KEBAB.test(error.code)) {
      throw new RequestError(error.status, error.code)
    }
    if (error && (error.code === 'ERR_OUT_OF_RANGE' || error.code === 'SQLITE_BUSY')) {
      throw new RequestError(503, 'unavailable')
    }
    throw error
  }
}

function parseReceipt(operationId, result) {
  if (result === null) return null
  if (!isPlainObject(result) ||
      !RECEIPT_KINDS.has(result.kind) ||
      !(result.parentOperationId === null || isOperationId(result.parentOperationId)) ||
      typeof result.requestedRevision !== 'string' || !HEX64.test(result.requestedRevision) ||
      !isTimestamp(result.recordedAt) ||
      result.operationId !== operationId ||
      !Number.isSafeInteger(result.generation) || result.generation < 1 ||
      typeof result.siteId !== 'string' || result.siteId.length === 0 ||
      !isDeviceId(result.deviceId) ||
      (result.kind === 'retry' && result.parentOperationId === null)) {
    throw new RequestError(503, 'unavailable')
  }
  const receipt = {
    kind: result.kind,
    parentOperationId: result.parentOperationId,
    requestedRevision: result.requestedRevision,
    recordedAt: result.recordedAt,
    operationId: result.operationId,
    generation: result.generation,
    siteId: result.siteId,
    deviceId: result.deviceId,
  }
  if (typeof result.editVersion === 'string' && HEX64.test(result.editVersion)) {
    receipt.editVersion = result.editVersion
  }
  return receipt
}

function readReceipt(ctx, deviceId, operationId, cancel = false) {
  if (typeof ctx.registry?.consoleJobReceipt !== 'function') {
    throw new RequestError(503, 'unavailable')
  }
  return parseReceipt(operationId, callRegistry(() =>
    ctx.registry.consoleJobReceipt(ctx.member, deviceId, operationId, cancel)))
}

function jobRequest(kind, payload, parentOperationId) {
  const job = {
    kind,
    parentOperationId,
    requestedRevision: payload.revision,
  }
  if (typeof payload.editVersion === 'string') job.editVersion = payload.editVersion
  return job
}

function reconcileReceipt(ctx, action, payload, receipt, job, siteId) {
  if (receipt === null) return false
  if (job.editVersion !== undefined && receipt.editVersion !== undefined &&
      receipt.editVersion !== job.editVersion) {
    auditStale(ctx, action, payload)
    throw new RequestError(409, 'stale-assignment')
  }
  if (receipt.kind !== job.kind ||
      receipt.parentOperationId !== job.parentOperationId ||
      receipt.requestedRevision !== job.requestedRevision ||
      receipt.generation !== payload.generation ||
      receipt.siteId !== siteId ||
      receipt.deviceId !== payload.deviceId) {
    throw new RequestError(409, 'stale-watch')
  }
  return true
}

function memberActor(member) {
  if (member && typeof member.id === 'string' &&
      typeof member.issuer === 'string' && typeof member.subject === 'string') {
    return actorHash(member)
  }
  return createHash('sha256').update(JSON.stringify([
    typeof member?.issuer === 'string' ? member.issuer : null,
    typeof member?.subject === 'string' ? member.subject : null,
    typeof member?.id === 'string' ? member.id : null,
  ])).digest('hex')
}

function organizationId(ctx) {
  const id = ctx.session?.organization?.id ?? ctx.config?.organization?.id
  return typeof id === 'string' && id.length > 0 ? id : null
}

function openStore(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS console_device_job (
      organization_id TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      site_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      parent_operation_id TEXT,
      actor_hash TEXT NOT NULL,
      kind TEXT NOT NULL CHECK (kind IN ('recheck', 'retry')),
      requested_revision TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (organization_id, operation_id)
    ) STRICT;
    CREATE INDEX IF NOT EXISTS console_device_job_lookup
      ON console_device_job (organization_id, device_id, generation, site_id, recorded_at);
  `)
  return {
    find: db.prepare('SELECT * FROM console_device_job WHERE organization_id = ? AND operation_id = ?'),
    insert: db.prepare(`
      INSERT INTO console_device_job
        (organization_id, operation_id, site_id, device_id, generation, parent_operation_id,
         actor_hash, kind, requested_revision, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `),
  }
}

function sameJob(row, job) {
  return row.site_id === job.siteId && row.device_id === job.deviceId &&
    row.generation === job.generation && row.parent_operation_id === job.parentOperationId &&
    row.actor_hash === job.actorHash && row.kind === job.kind &&
    row.requested_revision === job.requestedRevision
}

function requireExistingJob(store, organization, operationId, job) {
  const existing = store.find.get(organization, operationId)
  if (existing && !sameJob(existing, job)) throw new RequestError(409, 'stale-watch')
  return existing ?? null
}

function recordJob(store, row) {
  const existing = requireExistingJob(store, row.organizationId, row.operationId, row)
  if (existing) return { row: existing, created: false }
  const inserted = store.insert.run(
    row.organizationId, row.operationId, row.siteId, row.deviceId, row.generation,
    row.parentOperationId, row.actorHash, row.kind, row.requestedRevision, row.recordedAt,
  )
  if (inserted.changes !== 1) throw new RequestError(503, 'unavailable')
  return { row, created: true }
}

function parseDetail(deviceId, result) {
  if (!isPlainObject(result) || !isPlainObject(result.device) || result.device.id !== deviceId) {
    throw new RequestError(503, 'unavailable')
  }
  const { device } = result
  const control = device.reportControl
  const siteId = device.site?.id
  if (!isPlainObject(control) ||
      !Number.isSafeInteger(control.generation) || control.generation < 1 ||
      typeof control.revision !== 'string' || !HEX64.test(control.revision) ||
      typeof siteId !== 'string' || siteId.length === 0) {
    throw new RequestError(503, 'unavailable')
  }
  return {
    device,
    siteId,
    generation: control.generation,
    revision: control.revision,
  }
}

function readDevice(ctx, deviceId) {
  return parseDetail(deviceId, callRegistry(() => ctx.registry.detail(ctx.member, deviceId)))
}

function projectWatch(watch) {
  if (watch === null) return null
  if (!isPlainObject(watch) || !isOperationId(watch.operationId) ||
      !WATCH_STATES.has(watch.state) ||
      !isTimestamp(watch.startedAt) || !isTimestamp(watch.expiresAt) ||
      !(watch.finishedAt === null || isTimestamp(watch.finishedAt)) ||
      !(watch.sequence === null || (Number.isSafeInteger(watch.sequence) && watch.sequence >= 1)) ||
      typeof watch.canCancel !== 'boolean') {
    throw new RequestError(503, 'unavailable')
  }
  return {
    operationId: watch.operationId,
    state: watch.state,
    startedAt: watch.startedAt,
    expiresAt: watch.expiresAt,
    finishedAt: watch.finishedAt,
    sequence: watch.sequence,
    canCancel: watch.canCancel,
  }
}

function projectAttempts(attempts) {
  if (attempts === undefined) return []
  if (!Array.isArray(attempts) || attempts.length > 3) throw new RequestError(503, 'unavailable')
  return attempts.map(attempt => {
    if (!isPlainObject(attempt) ||
        !Number.isSafeInteger(attempt.attempt) || attempt.attempt < 1 ||
        !ATTEMPT_STATES.has(attempt.state) ||
        !Number.isSafeInteger(attempt.sequence) || attempt.sequence < 0 ||
        !isTimestamp(attempt.claimedAt) || !isTimestamp(attempt.expiresAt) ||
        !(attempt.startedAt === null || isTimestamp(attempt.startedAt))) {
      throw new RequestError(503, 'unavailable')
    }
    return {
      attempt: attempt.attempt,
      state: attempt.state,
      sequence: attempt.sequence,
      claimedAt: attempt.claimedAt,
      startedAt: attempt.startedAt,
      expiresAt: attempt.expiresAt,
    }
  })
}

function parseWatchEvidence(evidence, watch) {
  if (evidence === null) return null
  if (!isPlainObject(evidence) ||
      !hasExactKeys(evidence, ['operationId', 'sequence', 'finishedAt', 'preflight']) ||
      !watch || watch.state !== 'received' ||
      !isOperationId(evidence.operationId) || evidence.operationId !== watch.operationId ||
      !Number.isSafeInteger(evidence.sequence) || evidence.sequence !== watch.sequence ||
      !isTimestamp(evidence.finishedAt) || evidence.finishedAt !== watch.finishedAt) {
    throw new RequestError(503, 'unavailable')
  }
  if (evidence.preflight !== null) {
    if (!isPlainObject(evidence.preflight) || !isTimestamp(evidence.preflight.receivedAt) ||
        evidence.preflight.receivedAt !== watch.finishedAt) {
      throw new RequestError(503, 'unavailable')
    }
  }
  return { preflight: evidence.preflight }
}

function readWatchState(ctx, deviceId) {
  const result = callRegistry(() =>
    ctx.registry.reportWatch(ctx.member, deviceId, undefined, true, undefined, true))
  if (!isPlainObject(result) || result.id !== deviceId ||
      !Number.isSafeInteger(result.generation) || result.generation < 1 ||
      typeof result.revision !== 'string' || !HEX64.test(result.revision) ||
      !(result.watch === null || isPlainObject(result.watch))) {
    throw new RequestError(503, 'unavailable')
  }
  const watch = projectWatch(result.watch)
  const hasProjection = Object.hasOwn(result, 'watchEvidence')
  const evidence = hasProjection ? parseWatchEvidence(result.watchEvidence, watch) : null
  return {
    generation: result.generation,
    revision: result.revision,
    watch,
    attempts: projectAttempts(result.attempts),
    evidence,
    hasProjection,
  }
}

function parseMutation(deviceId, operationId, result) {
  if (!isPlainObject(result) || result.id !== deviceId ||
      !Number.isSafeInteger(result.generation) || result.generation < 1 ||
      typeof result.revision !== 'string' || !HEX64.test(result.revision) ||
      !isPlainObject(result.watch) || result.watch.operationId !== operationId) {
    throw new RequestError(503, 'unavailable')
  }
  return result
}

function enrolledIdentity(device) {
  const enrollment = device.enrollment
  if (enrollment === undefined || enrollment === null) return true
  if (!isPlainObject(enrollment) || !Array.isArray(enrollment.events)) return false
  if (enrollment.generation !== device.reportControl.generation) return false
  return enrollment.events.some(event =>
    isPlainObject(event) && event.generation === enrollment.generation &&
    typeof event.kind === 'string' && event.kind !== 'retired')
}

function pickPreflight(preflight) {
  const selected = {}
  for (const key of PREFLIGHT_KEYS) {
    if (Object.hasOwn(preflight, key)) selected[key] = preflight[key]
  }
  return selected
}

function displayedPreflight(device, watch) {
  const preflight = device.preflight
  if (!isPlainObject(preflight) || !isTimestamp(preflight.receivedAt)) return null
  const received = Date.parse(preflight.receivedAt)
  const started = Date.parse(watch.startedAt)
  // Only report evidence that actually arrived after this watch began; a
  // stale preflight from an earlier report is never presented as fresh.
  if (!(received >= started)) return null
  return preflight
}

function currentReportSequence(device) {
  if (Number.isSafeInteger(device.sequence) && device.sequence >= 0) return device.sequence
  const latest = Array.isArray(device.recentReports) ? device.recentReports[0] : null
  const sequence = latest?.sequence
  return Number.isSafeInteger(sequence) && sequence >= 0 ? sequence : null
}

function preflightEvidence(device, watch, evidence, hasProjection) {
  const none = { preflight: null, preflightFresh: false, preflightSource: null }
  if (!watch) return none
  if (hasProjection) {
    if (watch.state === 'received' && evidence && evidence.preflight !== null) {
      return {
        preflight: pickPreflight(evidence.preflight),
        preflightFresh: true,
        preflightSource: 'report',
      }
    }
    // The exact receipt had no preflight, or no matching verified snapshot
    // exists: later evidence is never inferred for this watch.
    return none
  }
  const preflight = displayedPreflight(device, watch)
  if (preflight === null) return none
  if (watch.state === 'received') {
    // Without a projection, the displayed preflight belongs to the current
    // device report; only the exact current sequence proves this watch.
    const sequence = currentReportSequence(device)
    if (sequence === null || sequence !== watch.sequence) return none
  }
  return {
    preflight: pickPreflight(preflight),
    preflightFresh: watch.state === 'received' && watch.finishedAt === preflight.receivedAt,
    preflightSource: 'report',
  }
}

function canRetryWatch(watch, evidence) {
  if (watch === null) return false
  if (watch.state === 'received') return !evidence.preflightFresh
  return FAILED_STATES.has(watch.state) && watch.finishedAt !== null
}

function retryOf(ctx, store, organization, siteId, deviceId, generation, operationId) {
  if (!operationId) return null
  const row = store.find.get(organization, operationId)
  const cached = row && row.site_id === siteId && row.device_id === deviceId &&
    row.generation === generation && typeof row.parent_operation_id === 'string'
    ? row.parent_operation_id
    : null
  const receipt = readReceipt(ctx, deviceId, operationId, false)
  if (receipt === null) return cached
  if (receipt.siteId !== siteId || receipt.deviceId !== deviceId || receipt.generation !== generation) {
    return null
  }
  return typeof receipt.parentOperationId === 'string' ? receipt.parentOperationId : null
}

function snapshot(ctx, deviceId, organization, store, nowMs) {
  const watchState = readWatchState(ctx, deviceId)
  const detail = readDevice(ctx, deviceId)
  if (watchState.generation !== detail.generation) throw new RequestError(409, 'stale-job')
  if (watchState.revision !== detail.revision) throw new RequestError(409, 'stale-job')
  const { watch, attempts } = watchState
  const evidence = preflightEvidence(
    detail.device, watch, watchState.evidence, watchState.hasProjection,
  )
  const status = watch === null
    ? 'idle'
    : watch.state === 'waiting'
      ? 'pending'
      : watch.state === 'received' && evidence.preflightFresh
        ? 'confirmed'
        : 'failed'
  const retryable = status === 'failed' && canRetryWatch(watch, evidence)
  return {
    deviceId,
    generation: watchState.generation,
    revision: watchState.revision,
    editVersion: detail.device.editVersion,
    status,
    watch,
    attempts,
    retryable,
    retryOf: retryOf(
      ctx, store, organization, detail.siteId, deviceId, watchState.generation, watch?.operationId,
    ),
    enrolled: enrolledIdentity(detail.device),
    preflight: evidence.preflight,
    preflightFresh: evidence.preflightFresh,
    preflightSource: evidence.preflightSource,
    asOf: new Date(nowMs).toISOString(),
  }
}

function audit(ctx, event, deviceId, summary) {
  if (typeof ctx.audit !== 'function') throw new RequestError(503, 'unavailable')
  ctx.audit(event, deviceId, summary)
}

function auditStale(ctx, action, payload) {
  if (typeof ctx.audit !== 'function') return
  const parent = payload.parentOperationId ? ` parent=${payload.parentOperationId}` : ''
  try {
    ctx.audit(action, payload.deviceId,
      `operation=${payload.operationId}${parent} generation=${payload.generation} state=stale-assignment`)
  } catch {
    // Best-effort audit must not mask the stale-assignment response.
  }
}

function verifyTarget(ctx, action, payload, detail) {
  if (payload.generation !== detail.generation) throw new RequestError(409, 'stale-job')
  if (Object.hasOwn(payload, 'editVersion') && payload.editVersion !== detail.device.editVersion) {
    auditStale(ctx, action, payload)
    throw new RequestError(409, 'stale-assignment')
  }
}

function readAction(ctx, payload, store, organization, nowMs) {
  return snapshot(ctx, payload.deviceId, organization, store, nowMs)
}

function startAction(ctx, action, payload, store, organization, actor, recordedAt, nowMs) {
  const detail = readDevice(ctx, payload.deviceId)
  verifyTarget(ctx, action, payload, detail)
  const job = {
    organizationId: organization,
    siteId: detail.siteId,
    deviceId: payload.deviceId,
    generation: payload.generation,
    parentOperationId: null,
    actorHash: actor,
    kind: 'recheck',
    requestedRevision: payload.revision,
  }
  const existing = requireExistingJob(store, organization, payload.operationId, job)
  let receipt = null
  if (!existing) {
    receipt = readReceipt(ctx, payload.deviceId, payload.operationId, false)
    reconcileReceipt(ctx, action, payload, receipt, job, detail.siteId)
    if (!receipt) {
      const watchState = readWatchState(ctx, payload.deviceId)
      if (watchState.generation !== detail.generation) throw new RequestError(409, 'stale-job')
      if (watchState.watch !== null && watchState.watch.operationId === payload.operationId) {
        throw new RequestError(409, 'stale-watch')
      }
    }
  }
  const result = callRegistry(() => ctx.registry.reportWatch(ctx.member, payload.deviceId, {
    action: 'start',
    operationId: payload.operationId,
    revision: payload.revision,
  }, false, jobRequest('recheck', payload, null)))
  parseMutation(payload.deviceId, payload.operationId, result)
  const recorded = recordJob(store, {
    ...job,
    operationId: payload.operationId,
    recordedAt: receipt ? receipt.recordedAt : recordedAt,
  })
  const snap = snapshot(ctx, payload.deviceId, organization, store, nowMs)
  if (recorded.created && !receipt) {
    audit(ctx, action, payload.deviceId,
      `operation=${payload.operationId} generation=${payload.generation} state=${snap.watch?.state ?? 'none'}`)
  }
  return snap
}

function cancelAction(ctx, action, payload, store, organization, nowMs) {
  const detail = readDevice(ctx, payload.deviceId)
  if (payload.generation !== detail.generation) throw new RequestError(409, 'stale-job')
  const cancelJob = jobRequest('cancel', payload, null)
  const receipt = readReceipt(ctx, payload.deviceId, payload.operationId, true)
  const receiptReplay = reconcileReceipt(ctx, action, payload, receipt, cancelJob, detail.siteId)
  const prior = readWatchState(ctx, payload.deviceId)
  const replay = receiptReplay || (prior.watch !== null &&
    prior.watch.operationId === payload.operationId && prior.watch.state === 'cancelled')
  const result = callRegistry(() => ctx.registry.reportWatch(ctx.member, payload.deviceId, {
    action: 'cancel',
    operationId: payload.operationId,
    revision: payload.revision,
  }, false, cancelJob))
  parseMutation(payload.deviceId, payload.operationId, result)
  const snap = snapshot(ctx, payload.deviceId, organization, store, nowMs)
  if (!replay) {
    audit(ctx, action, payload.deviceId,
      `operation=${payload.operationId} generation=${payload.generation} state=${snap.watch?.state ?? 'none'}`)
  }
  return snap
}

function retryAction(ctx, action, payload, store, organization, actor, recordedAt, nowMs) {
  const detail = readDevice(ctx, payload.deviceId)
  verifyTarget(ctx, action, payload, detail)
  const job = {
    organizationId: organization,
    siteId: detail.siteId,
    deviceId: payload.deviceId,
    generation: payload.generation,
    parentOperationId: payload.parentOperationId,
    actorHash: actor,
    kind: 'retry',
    requestedRevision: payload.revision,
  }
  const existing = requireExistingJob(store, organization, payload.operationId, job)
  let receipt = null
  if (!existing) {
    receipt = readReceipt(ctx, payload.deviceId, payload.operationId, false)
    reconcileReceipt(ctx, action, payload, receipt, job, detail.siteId)
    if (!receipt) {
      const watchState = readWatchState(ctx, payload.deviceId)
      if (watchState.generation !== detail.generation) throw new RequestError(409, 'stale-job')
      if (payload.revision !== watchState.revision) throw new RequestError(409, 'stale-watch')
      const { watch } = watchState
      if (!watch || watch.operationId !== payload.parentOperationId) {
        if (watch && watch.operationId === payload.operationId) {
          throw new RequestError(409, 'stale-watch')
        }
        throw new RequestError(409, 'stale-job')
      }
      const evidence = preflightEvidence(
        detail.device, watch, watchState.evidence, watchState.hasProjection,
      )
      if (!canRetryWatch(watch, evidence)) throw new RequestError(409, 'stale-job')
    }
  }
  const result = callRegistry(() => ctx.registry.reportWatch(ctx.member, payload.deviceId, {
    action: 'start',
    operationId: payload.operationId,
    revision: payload.revision,
  }, false, jobRequest('retry', payload, payload.parentOperationId)))
  parseMutation(payload.deviceId, payload.operationId, result)
  const recorded = recordJob(store, {
    ...job,
    operationId: payload.operationId,
    recordedAt: receipt ? receipt.recordedAt : recordedAt,
  })
  const snap = snapshot(ctx, payload.deviceId, organization, store, nowMs)
  if (recorded.created && !receipt) {
    audit(ctx, action, payload.deviceId,
      `operation=${payload.operationId} parent=${payload.parentOperationId} generation=${payload.generation} state=${snap.watch?.state ?? 'none'}`)
  }
  return snap
}

export function jobs(ctx, action, payload) {
  if (ctx === null || typeof ctx !== 'object') throw new RequestError(503, 'unavailable')
  if (typeof ctx.requireAdmin !== 'function') throw new RequestError(503, 'unavailable')
  ctx.requireAdmin()
  if (ctx.admin === false) throw new RequestError(403, 'forbidden')

  let parsed
  if (action === 'jobs.read') parsed = parseRead(payload)
  else if (action === 'jobs.start') parsed = parseCommand(payload, true)
  else if (action === 'jobs.cancel') parsed = parseCommand(payload, false)
  else if (action === 'jobs.retry') parsed = parseRetry(payload)
  else throw new RequestError(404, 'not-found')

  const db = ctx.db
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new RequestError(503, 'unavailable')
  }
  const organization = organizationId(ctx)
  if (!organization) throw new RequestError(503, 'unavailable')
  const nowMs = Number.isSafeInteger(ctx.now) ? ctx.now : Date.now()
  const recordedAt = new Date(nowMs).toISOString()
  const actor = memberActor(ctx.member)
  const store = openStore(db)

  if (action === 'jobs.read') return readAction(ctx, parsed, store, organization, nowMs)
  if (action === 'jobs.start') return startAction(ctx, action, parsed, store, organization, actor, recordedAt, nowMs)
  if (action === 'jobs.cancel') return cancelAction(ctx, action, parsed, store, organization, nowMs)
  return retryAction(ctx, action, parsed, store, organization, actor, recordedAt, nowMs)
}
