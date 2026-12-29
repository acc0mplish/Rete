import { exactRecord, positiveInteger, targetKeys, utcMillis, validTarget } from './mobile-binding.mjs'

const common = [...targetKeys, 'observationEpoch', 'sequence', 'platform', 'role']
const androidPhases = ['requesting', 'approved', 'sharing', 'stopped', 'unknown']
const iosPhases = ['starting', 'running', 'paused', 'stopped', 'unknown']

export function validReport(report) {
  if (!report || typeof report !== 'object') return false
  if (exactRecord(report, common)) {
    if (report.role !== 'controller') return false
  } else if (exactRecord(report, [...common, 'shareGeneration', 'phase', 'resumed', 'accessibility'])) {
    if (report.role !== 'share' || report.platform !== 'android' ||
        !androidPhases.includes(report.phase) || typeof report.resumed !== 'boolean' ||
        !['enabled', 'disabled', 'unknown'].includes(report.accessibility)) return false
  } else if (exactRecord(report, [...common, 'shareGeneration', 'phase'])) {
    if (report.role !== 'share' || report.platform !== 'ios' ||
        !iosPhases.includes(report.phase)) return false
  } else {
    return false
  }

  return validTarget(report) && ['android', 'ios'].includes(report.platform) &&
    positiveInteger(report.observationEpoch) && positiveInteger(report.sequence) &&
    (report.role === 'controller' || positiveInteger(report.shareGeneration))
}

export function projectMobileRole(report, receivedAt, now) {
  const { organizationId, siteId, deviceId, generation, platform, role, phase } = report
  const lastSeenAt = receivedAt
  const expired = !utcMillis(receivedAt) || !utcMillis(now) || now < receivedAt ||
    now - receivedAt >= (platform === 'ios' && role === 'share' ? 6_000 : 10_000)
  const delayed = expired || phase === 'paused' || report.resumed === false
  let display = 'not-applicable'
  let input = 'not-applicable'

  if (role === 'share') {
    const running = phase === 'sharing' || phase === 'running'
    if (phase === 'stopped') display = 'stopped'
    else if (delayed) display = 'stale'
    else display = running ? 'active' : 'unknown'

    if (platform === 'ios') input = 'view-only'
    else if (display === 'active') input = report.accessibility
    else input = display === 'stopped' ? 'disabled' : 'unknown'
  }

  return Object.freeze({ organizationId, siteId, deviceId, generation,
    observationEpoch: report.observationEpoch, sequence: report.sequence,
    platform, role, display, input, lastSeenAt, delayed })
}
