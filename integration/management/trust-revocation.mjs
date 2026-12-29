import { isDeepStrictEqual } from 'node:util'
import { checkTrustCheckpoint } from './registry/trust-checkpoint.mjs'
import { parseTrustCheckpoint } from './registry/trust-rollout-config.mjs'
import { guarded, readCheckpointState, unavailable } from './registry/trust-rollout-store.mjs'
import { isDeviceId } from './registry/validation.mjs'
import { parseHostConfirmation, parseTrustRevocation } from './trust-revocation-store.mjs'

const organizationPattern = /^[A-Za-z0-9_-]{1,64}(?![\s\S])/
const positive = value => Number.isSafeInteger(value) && value > 0
const hostKey = (deviceId, generation, revision) => JSON.stringify([deviceId, generation, revision])

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every(field => Object.hasOwn(value, field))
}

function parseCheckpoint(value) {
  if (value === null || typeof value !== 'object') return
  if (value.retired instanceof Set) {
    return parseTrustCheckpoint({
      organizationId: value.organizationId, revision: value.revision,
      previousKeyId: value.previousKeyId, targetKeyId: value.targetKeyId,
      retiredKeyIds: [...value.retired],
    })
  }
  return parseTrustCheckpoint(value)
}

function parseHost(value) {
  if (!exactFields(value, ['organizationId', 'id', 'generation', 'connected']) ||
      typeof value.organizationId !== 'string' || !organizationPattern.test(value.organizationId) ||
      !isDeviceId(value.id) || !positive(value.generation) || typeof value.connected !== 'boolean') return
  return value
}

function scopedHosts(values, organizationId) {
  if (!Array.isArray(values)) unavailable()
  const ids = new Set()
  const hosts = []
  for (const value of values) {
    const host = parseHost(value)
    if (!host) unavailable()
    if (host.organizationId !== organizationId) continue
    if (ids.has(host.id)) unavailable()
    ids.add(host.id)
    hosts.push(host)
  }
  return hosts.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0)
}

function normalizeRevocations(values, organizationId) {
  if (!Array.isArray(values)) unavailable()
  const records = values.map(value => {
    const record = parseTrustRevocation(value)
    if (!record || record.organizationId !== organizationId) unavailable()
    return record
  }).sort((left, right) => left.revision - right.revision)
  let previous = 0
  const keys = new Set()
  for (const record of records) {
    if (record.revision <= previous || keys.has(record.revokedKeyId)) unavailable()
    previous = record.revision
    keys.add(record.revokedKeyId)
  }
  return records
}

function normalizeConfirmations(values, organizationId) {
  if (!Array.isArray(values)) unavailable()
  return values.map(value => {
    const record = parseHostConfirmation(value)
    if (!record) unavailable()
    return record
  }).filter(record => record.organizationId === organizationId)
}

function requireRevocationEvidence(record, checkpoint, organizationId) {
  if (!checkpoint || checkpoint.organizationId !== organizationId ||
      checkpoint.revision < record.revision || !checkpoint.retired.has(record.revokedKeyId)) unavailable()
}

function classify(confirmation, context, resolve) {
  if (confirmation === undefined || confirmation === null) return 'missing'
  if (context === null || typeof context !== 'object' ||
      typeof context.organizationId !== 'string' || !organizationPattern.test(context.organizationId)) {
    unavailable()
  }
  const record = parseHostConfirmation(confirmation)
  if (!record) return 'invalid'
  if (record.organizationId !== context.organizationId) return 'foreign'
  const { organizationId, revocation: supplied } = context
  if (supplied === null) return 'no-revocation'
  const { revocations } = context
  const records = revocations === undefined ? undefined : normalizeRevocations(revocations, organizationId)
  const revocation = supplied === undefined ? records?.at(-1) : parseTrustRevocation(supplied)
  if (!revocation && supplied === undefined) return 'no-revocation'
  if (!revocation || revocation.organizationId !== organizationId) unavailable()
  if (records && !isDeepStrictEqual(records.at(-1), revocation)) unavailable()
  const checkpoint = parseCheckpoint(context.checkpoint)
  for (const item of records ?? [revocation]) requireRevocationEvidence(item, checkpoint, organizationId)
  if (record.revision !== revocation.revision) return 'stale'
  const hosts = scopedHosts(context.hosts ?? [], context.organizationId)
  const host = hosts.find(candidate => candidate.id === record.deviceId)
  if (!host || host.generation !== record.generation) return 'stale'
  return resolve(record, revocation, saved => {
    for (const item of saved) requireRevocationEvidence(item, checkpoint, organizationId)
    if (records && !isDeepStrictEqual(records, saved)) unavailable()
  })
}

export function classifyHostTermination(confirmation, context) {
  return classify(confirmation, context, record => {
    const confirmations = normalizeConfirmations(context.confirmations ?? [], record.organizationId)
    return confirmations.some(item => isDeepStrictEqual(item, record)) ? 'duplicate' : 'matched'
  })
}

export function applyHostTermination(store, confirmation, context) {
  return classify(confirmation, context, (record, revocation, verifyHistory) => {
    if (!store || store.organizationId !== record.organizationId || typeof store.confirm !== 'function') unavailable()
    const inserted = store.confirm(record, revocation.revokedKeyId, verifyHistory)
    if (inserted === null) return 'stale'
    return inserted ? 'matched' : 'duplicate'
  })
}

export function evaluateTrustRevocation(context) {
  if (context === null || typeof context !== 'object') unavailable()
  const { organizationId } = context
  if (typeof organizationId !== 'string' || !organizationPattern.test(organizationId)) unavailable()
  const checkpoint = parseCheckpoint(context.checkpoint)
  if (!checkpoint || checkpoint.organizationId !== organizationId) unavailable()
  const revocations = normalizeRevocations(context.revocations ?? [], organizationId)
  const hosts = scopedHosts(context.hosts ?? [], organizationId)
  const confirmations = normalizeConfirmations(context.confirmations ?? [], organizationId)
  for (const revocation of revocations) {
    requireRevocationEvidence(revocation, checkpoint, organizationId)
  }
  const active = revocations.at(-1)
  if (!active) {
    const rows = hosts.map(host => ({
      id: host.id, generation: host.generation,
      status: host.connected ? 'not-required' : 'disconnected',
    }))
    return Object.freeze({
      organizationId, active: false, revocation: null,
      enrollment: Object.freeze({ blocked: false }),
      pendingApprovals: Object.freeze({ blocked: false }),
      hosts: Object.freeze(rows), pendingTermination: Object.freeze([]),
      terminationComplete: true, termination: 'none',
    })
  }
  const confirmed = new Set(confirmations
    .filter(item => item.revision === active.revision)
    .map(item => hostKey(item.deviceId, item.generation, item.revision)))
  const rows = hosts.map(host => {
    const acknowledged = confirmed.has(hostKey(host.id, host.generation, active.revision))
    return {
      id: host.id, generation: host.generation,
      status: acknowledged ? 'terminated' : host.connected ? 'pending-termination' : 'disconnected',
    }
  })
  const pending = rows.filter(row => row.status === 'pending-termination').map(row => row.id)
  const complete = pending.length === 0
  return Object.freeze({
    organizationId, active: true,
    revocation: Object.freeze({ revision: active.revision, revokedKeyId: active.revokedKeyId }),
    enrollment: Object.freeze({ blocked: true }),
    pendingApprovals: Object.freeze({ blocked: true }),
    hosts: Object.freeze(rows), pendingTermination: Object.freeze(pending),
    terminationComplete: complete,
    termination: complete ? 'complete' : 'pending-termination',
  })
}

export function reconcileTrustRevocation(db, organizationId, checkpoint, store) {
  return guarded(() => {
    if (typeof organizationId !== 'string' || !organizationPattern.test(organizationId) ||
        !store || typeof store.latest !== 'function' || typeof store.revocations !== 'function' ||
        store.organizationId !== organizationId) {
      unavailable()
    }
    const parsed = parseCheckpoint(checkpoint)
    if (checkpoint !== undefined && (!parsed || parsed.organizationId !== organizationId)) unavailable()
    const state = readCheckpointState(db, organizationId)
    const records = normalizeRevocations(store.revocations(), organizationId)
    for (const record of records) requireRevocationEvidence(record, parsed, organizationId)
    const revocation = records.at(-1) ?? null
    const latest = store.latest()
    const head = parseTrustRevocation(latest)
    if (latest != null && (!head || head.organizationId !== organizationId)) unavailable()
    if (head?.revision !== revocation?.revision || head?.revokedKeyId !== revocation?.revokedKeyId) unavailable()
    if (parsed) {
      checkTrustCheckpoint(parsed, state.revision, state.previous_key_id, state.target_key_id)
    }
    return Object.freeze({ revision: state.revision, revocation })
  })
}
