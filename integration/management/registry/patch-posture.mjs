import { isPatchTime, readPatchState } from './patch-state.mjs'
import {
  exactFields, isGeneration, isSoftwareFixtureId, isSoftwareVersion, projectSoftwareSnapshot,
} from './software-snapshot.mjs'

function fail(status, code) {
  throw Object.assign(new Error(code), { status, code })
}

const keys = ['organizationId', 'scopeRevision', 'approvalRevision', 'deviceId', 'productId']

function approvedVersions(baseline, request) {
  if (!exactFields(baseline, ['productId', 'approvalRevision', 'approved', 'versions']) ||
      baseline.productId !== request.productId || baseline.approvalRevision !== request.approvalRevision ||
      baseline.approved !== true || !Array.isArray(baseline.versions)) return null
  const versions = new Set()
  for (const version of baseline.versions) {
    if (!isSoftwareVersion(version) || versions.has(version)) return null
    versions.add(version)
  }
  return versions.size ? versions : null
}

// The injected lookup must authorize device membership and read policy, allowedProducts, generation and
// the current #116 projection together for this organization and scope.
export function createPatchPosture({ scope, lookupScoped, now, maxAgeMs }) {
  if (!Number.isSafeInteger(maxAgeMs) || maxAgeMs <= 0) throw new TypeError('invalid freshness window')

  return (principal, request) => {
    const access = scope(principal)
    if (access?.admin !== true || !(access.allowed instanceof Set)) fail(403, 'forbidden')
    if (!exactFields(request, keys) || !keys.every(key => isSoftwareFixtureId(request[key]))) {
      fail(400, 'invalid-query')
    }
    if (request.organizationId !== access.organizationId || request.scopeRevision !== access.revision) {
      fail(403, 'forbidden')
    }

    const { productId, deviceId, approvalRevision } = request
    const record = lookupScoped({
      organizationId: access.organizationId, scopeRevision: access.revision, allowed: access.allowed,
      deviceId, productId,
    })
    if (!record || record.organizationId !== access.organizationId || record.deviceId !== deviceId ||
        !access.allowed.has(record.siteId) || !isSoftwareFixtureId(record.siteId)) fail(404, 'not-found')
    if (record.approvalRevision !== approvalRevision) fail(409, 'approval-changed')

    const unknown = reason => ({
      ...request, status: 'unknown', reason, version: null, observedAt: null, ...readPatchState(null, {}),
    })
    if (record.allowed !== true) return unknown('not-allowed')
    const versions = approvedVersions(record.baseline, request)
    if (!versions) return unknown('baseline-unapproved')
    if (record.snapshot === null) return unknown('not-reported')
    const snapshot = projectSoftwareSnapshot(record.snapshot, record.allowedProducts)
    if (snapshot?.deviceId !== deviceId || !isGeneration(record.generation)) return unknown('invalid-report')
    if (snapshot.generation !== record.generation) return unknown('generation-mismatch')
    const asOf = now()
    if (!isPatchTime(asOf) || snapshot.observedAt > asOf) return unknown('invalid-report')
    if (asOf - snapshot.observedAt >= maxAgeMs) return unknown('stale-report')
    const product = snapshot.software.find(item => item.productId === productId)
    if (!product) return unknown('not-reported')

    const { observedAt } = snapshot
    const { version } = product
    const compliant = versions.has(version)
    const state = readPatchState(record.evidence, {
      deviceId, generation: snapshot.generation, productId, version, observedAt, approvalRevision,
    })
    return {
      ...request, status: compliant ? 'compliant' : 'noncompliant',
      reason: compliant ? 'approved-version' : 'version-not-approved', version, observedAt, ...state,
    }
  }
}
