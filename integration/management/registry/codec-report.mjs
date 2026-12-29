import { fail } from './validation.mjs'

// Mirrors client/src/lib/codec.ts CODEC_CHOICES (the existing capability declaration).
export const CODEC_CHOICES = Object.freeze(['av1', 'h265', 'h264', 'av1High', 'riv'])
// Mirrors the existing codec compatibility failure reasons plus a probe failure.
export const CODEC_FAILURE_CATEGORIES = Object.freeze([
  'bothMissing', 'decoderMissing', 'hostMissing', 'encoderMissing', 'probeFailed',
])
const ENVELOPE_FIELDS = ['sequence', 'evidence']
const EVIDENCE_FIELDS = [
  'deviceId', 'generation', 'observedAt', 'codec', 'supported', 'failureCategory',
]

export const isCodecFixtureId = value => typeof value === 'string' &&
  /^(?:test|fixture)-[a-z0-9][a-z0-9_-]{0,55}$/u.exec(value)?.[0] === value
const isGeneration = value => Number.isSafeInteger(value) && value > 0
const isObservedAt = value => Number.isSafeInteger(value) && value >= 0 &&
  value <= 8_640_000_000_000_000

function exactFields(value, fields) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length &&
    fields.every(key => {
      const descriptor = Object.getOwnPropertyDescriptor(value, key)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
    })
}

export function projectCodecEvidence(value, device, reporter) {
  if (!exactFields(value, EVIDENCE_FIELDS)) return null
  const { deviceId, generation, observedAt, codec, supported, failureCategory } = value
  if (!isCodecFixtureId(deviceId) || device?.deviceId !== deviceId ||
      reporter?.deviceId !== deviceId || generation !== device.generation ||
      reporter.generation !== generation || !isObservedAt(observedAt) ||
      !CODEC_CHOICES.includes(codec) || typeof supported !== 'boolean' ||
      !(failureCategory === null || CODEC_FAILURE_CATEGORIES.includes(failureCategory)) ||
      (supported && failureCategory !== null)) return null
  return Object.freeze({ deviceId, generation, observedAt, codec, supported, failureCategory })
}

const acceptedIdentity = device => [
  device.organizationId, device.bindingId, device.generation, device.consentRevision,
]

function validEnrollment(device, deviceId) {
  return isCodecFixtureId(deviceId) && device?.deviceId === deviceId &&
    isCodecFixtureId(device.organizationId) && isCodecFixtureId(device.groupId) &&
    isCodecFixtureId(device.bindingId) && isGeneration(device.generation) &&
    device.management === 'managed' && device.lifecycle === 'active' &&
    device.reportingEnabled === true && device.codecConsent === true &&
    isGeneration(device.consentRevision) && device.policy === 'allow' &&
    device.moduleDecision === 'Allow' && device.identifierReused !== true && device.reused !== true
}

function validAccess(access) {
  return access?.role === 'admin' && access.permissions?.codecRead === true &&
    isCodecFixtureId(access.actorId) && isCodecFixtureId(access.organizationId) &&
    isGeneration(access.scopeRevision) && access.groups instanceof Set &&
    [...access.groups].every(isCodecFixtureId)
}

function reporterMatches(reporter, device) {
  return reporter?.permissions?.codecReport === true &&
    reporter.deviceId === device.deviceId && reporter.organizationId === device.organizationId &&
    reporter.bindingId === device.bindingId && reporter.generation === device.generation &&
    reporter.consentRevision === device.consentRevision
}

const viewEvidence = ({ codec, supported, failureCategory }) => ({
  codec, supported, failureCategory,
})

// All adapters are synchronous, server-owned synthetic fixtures. Audit must acknowledge a record.
export function createCodecReport({ readDevice: lookup, resolveReporter: resolve, resolveAdmin, audit }) {
  const fields = ['deviceId', 'organizationId', 'groupId', 'bindingId', 'generation', 'management',
    'lifecycle', 'reportingEnabled', 'codecConsent', 'consentRevision', 'policy', 'moduleDecision',
    'identifierReused', 'reused']
  function readDevice(id) {
    const device = lookup(id)
    return Object.freeze(Object.fromEntries(fields.map(key => [key, device?.[key]])))
  }
  function resolveReporter(session) {
    const { deviceId, organizationId, bindingId, generation, consentRevision, permissions } = resolve(session) ?? {}
    return Object.freeze({ deviceId, organizationId, bindingId, generation, consentRevision,
      permissions: Object.freeze({ codecReport: permissions?.codecReport }) })
  }
  const entries = new Map()
  const busy = new Set()

  // Synchronous adapters cannot wait for their own audit callback to return.
  function serialized(deviceId, operation) {
    if (busy.has(deviceId)) fail(503, 'unavailable')
    busy.add(deviceId)
    try {
      return operation()
    } finally {
      busy.delete(deviceId)
    }
  }
  function record(event) {
    let saved
    try {
      saved = audit(event)
    } catch {
      fail(503, 'unavailable')
    }
    if (saved !== true) fail(503, 'unavailable')
  }
  function reconcile(deviceId, device) {
    const entry = entries.get(deviceId)
    if (!entry) return
    if (!validEnrollment(device, deviceId)) {
      entry.evidence = null
      return
    }
    const identity = acceptedIdentity(device)
    if (entry.identity.some((value, index) => value !== identity[index])) entries.delete(deviceId)
  }
  function admin(session) {
    const access = resolveAdmin(session)
    if (!validAccess(access)) fail(403, 'forbidden')
    return access
  }
  function report(session, input) {
    const reporter = resolveReporter(session)
    const deviceId = reporter?.deviceId
    if (!isCodecFixtureId(deviceId) || reporter?.permissions?.codecReport !== true) {
      fail(403, 'forbidden')
    }
    return serialized(deviceId, () => accept(deviceId, session, reporter, input))
  }
  function accept(deviceId, session, reporter, input) {
    const device = readDevice(deviceId)
    reconcile(deviceId, device)
    if (!validEnrollment(device, deviceId) || !reporterMatches(reporter, device)) {
      fail(403, 'forbidden')
    }
    const { sequence, evidence: raw } = exactFields(input, ENVELOPE_FIELDS) ? input : {}
    const evidence = isGeneration(sequence) ? projectCodecEvidence(raw, device, reporter) : null
    const identity = acceptedIdentity(device)
    const previous = entries.get(deviceId)
    const accepted = evidence !== null && sequence > (previous?.sequence ?? 0) &&
      evidence.observedAt >= (previous?.observedAt ?? 0)
    const { organizationId, groupId } = device
    const receipt = { action: 'report', organizationId, deviceId }
    const authorized = () => {
      const grant = resolveReporter(session)
      const current = readDevice(deviceId)
      reconcile(deviceId, current)
      return validEnrollment(current, deviceId) && current.groupId === groupId &&
        reporterMatches(grant, current) &&
        acceptedIdentity(current).every((value, index) => value === identity[index])
    }
    record({ ...receipt, phase: 'intent' })
    const allowed = authorized()
    // Audit the proposed decision. Only the post-audit commit returns acceptance.
    record({ ...receipt, phase: 'result', outcome: allowed && accepted ? 'prepared' : 'rejected' })
    if (!authorized() || !allowed) fail(403, 'forbidden')
    if (!accepted) return { status: 'rejected' }
    entries.set(deviceId, { identity, sequence, observedAt: evidence.observedAt, evidence })
    return { status: 'accepted' }
  }
  function reconcileDevice(deviceId) {
    if (!isCodecFixtureId(deviceId)) fail(400, 'invalid-device')
    serialized(deviceId, () => reconcile(deviceId, readDevice(deviceId)))
  }
  function readCodecReport(session, deviceId) {
    return serialized(deviceId, () => detail(session, deviceId))
  }
  function detail(session, deviceId) {
    const access = admin(session)
    if (!isCodecFixtureId(deviceId)) fail(400, 'invalid-device')
    const device = readDevice(deviceId)
    reconcile(deviceId, device)
    if (!validEnrollment(device, deviceId) || access.organizationId !== device.organizationId ||
        !access.groups.has(device.groupId)) fail(403, 'forbidden')
    const { actorId, organizationId, scopeRevision } = access
    const { groupId, generation } = device
    const identity = acceptedIdentity(device)
    const receipt = { action: 'detail', organizationId, actorId }
    record({ ...receipt, phase: 'intent' })
    const authorized = () => {
      const grant = resolveAdmin(session)
      const current = readDevice(deviceId)
      reconcile(deviceId, current)
      return validAccess(grant) && grant.actorId === actorId && grant.organizationId === organizationId &&
        grant.scopeRevision === scopeRevision && grant.groups.has(groupId) &&
        validEnrollment(current, deviceId) && current.groupId === groupId &&
        acceptedIdentity(current).every((value, index) => value === identity[index])
    }
    const allowed = authorized()
    const entry = entries.get(deviceId)
    if (allowed) {
      record({ ...receipt, phase: 'result', outcome: 'prepared', proposedCount: entry?.evidence ? 1 : 0 })
    } else {
      record({ ...receipt, phase: 'result', outcome: 'rejected', returnedCount: 0 })
    }
    if (!authorized() || !allowed) fail(403, 'forbidden')
    const evidence = entry?.evidence ? viewEvidence(entry.evidence) : null
    return { scopeRevision, deviceId, generation, evidence }
  }

  return { report, reconcileDevice, readCodecReport, readCodecObservation: readCodecReport }
}
