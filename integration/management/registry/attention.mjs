export const attentionFeatures = Object.freeze(['terminal', 'clipboard.text-image', 'core.host'])
export const attentionPolicyModules = Object.freeze(['terminal', 'clipboard.text-image'])
export const attentionReasonValues = Object.freeze([
  'version-below', 'update-failed', 'policy-mismatch', 'permission-required', 'disk-low',
])

export function attentionEligible(row, outages, asOf) {
  if (row === null || typeof row !== 'object' || row.reportSuspended === true) return false
  if (outages.has(row.site?.id)) return false
  if (row.lastReportAt === null || row.lastReportAt === undefined) return false
  if (row.reportState !== 'normal') return false
  if (asOf !== undefined && row.lastReportAt > asOf) return false
  return true
}

export function policyMismatchOf(observation) {
  return observation !== null && typeof observation === 'object' &&
    typeof observation.local === 'string' && typeof observation.effective === 'string' &&
    observation.local !== observation.effective
}

export function preflightDiskLow(preflight) {
  return preflight !== null && typeof preflight === 'object' && preflight.space === 'insufficient'
}

const telemetryReasons = new Set(attentionReasonValues.filter(reason => reason !== 'version-below'))

export function projectAttentionReasons({
  row, policyMismatch = false, permissionRequired = false, diskLow = false, updateError = null,
} = {}) {
  const reasons = new Set()
  const versionTarget = row?.versionTarget
  if (versionTarget?.target !== null && versionTarget?.target !== undefined &&
      versionTarget.state === 'below') {
    reasons.add('version-below')
  }
  if (typeof updateError === 'string' && telemetryReasons.has(updateError)) {
    reasons.add(updateError)
  }
  if (policyMismatch === true) reasons.add('policy-mismatch')
  if (permissionRequired === true) reasons.add('permission-required')
  if (diskLow === true) reasons.add('disk-low')
  return [...reasons]
}
