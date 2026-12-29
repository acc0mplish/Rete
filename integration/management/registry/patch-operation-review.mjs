import { createHash } from 'node:crypto'
import { isPatchTime } from './patch-state.mjs'
import { createPatchPosture } from './patch-posture.mjs'
import { isGeneration, projectSoftwareSnapshot } from './software-snapshot.mjs'

export const activityOf = record => ['active', 'idle'].includes(record?.activity) ? record.activity : 'unknown'

export function validatedReport(record, request, asOf) {
  const snapshot = projectSoftwareSnapshot(record.snapshot, record.allowedProducts)
  return snapshot && snapshot.deviceId === request.deviceId &&
    snapshot.generation === record.generation && isPatchTime(asOf) && snapshot.observedAt <= asOf &&
    isGeneration(record.reportSequence)
    ? {
        sequence: record.reportSequence,
        observedAt: snapshot.observedAt,
        version: snapshot.software.find(item => item.productId === request.productId)?.version ?? null,
        digest: createHash('sha256').update(JSON.stringify(snapshot)).digest('hex'),
      }
    : null
}

export function inspectPatchOperation({ scope, lookupScoped, now, maxAgeMs }, principal, request) {
  let record
  const compare = createPatchPosture({
    scope, now, maxAgeMs,
    lookupScoped(query) {
      record = lookupScoped(query)
      return record
    },
  })
  const posture = compare(principal, request)
  const report = validatedReport(record, request, now())
  return { record, posture, report }
}

export function reviewPatchOperation({ current, before, startedAt, applyOutcome, fixtureVersion, ordered, targetVersion }) {
  if (applyOutcome === 'failed') return { status: 'failed', reason: 'fixture-apply-failed' }
  if (applyOutcome !== 'applied') return { status: 'unknown', reason: 'fixture-apply-unconfirmed' }
  if (!current) return { status: 'unknown', reason: 'current-policy-unavailable' }
  if (current.posture.status === 'unknown') return { status: 'unknown', reason: current.posture.reason }
  if (!current.record.baseline.versions.includes(targetVersion)) {
    return { status: 'unknown', reason: 'target-no-longer-approved' }
  }
  const { report } = current
  if (!ordered || report.sequence <= before.sequence || report.observedAt <= startedAt) {
    return { status: 'unknown', reason: 'report-not-newer' }
  }
  if (fixtureVersion === null) return { status: 'unknown', reason: 'fixture-read-unconfirmed' }
  if (current.posture.status !== 'compliant' || report.version !== targetVersion || fixtureVersion !== targetVersion) {
    return { status: 'failed', reason: 'verification-failed' }
  }
  return { status: 'compliant', reason: 'approved-version-verified' }
}
