import { validPreflight } from './registry/preflight.mjs'
import { reportDelayMs } from './registry/report-recovery.mjs'
import { validateReport } from './registry/validation.mjs'

// Compose the existing registry report from a current native preflight reply.
// The native command has no evidence of actual use, denial, or restart need.
export function composeMacPermissionReport({ id, generation, sequence, version }, { arch, space, requiredMiB }, check) {
  const confirmed = typeof check?.screen === 'boolean' && typeof check?.input === 'boolean'
  const report = {
    id, generation, sequence, os: 'macos', version,
    preflight: {
      arch, space, requiredMiB,
      screen: confirmed && check.screen ? 'granted' : 'unknown',
      input: confirmed && check.input ? 'granted' : 'unknown',
    },
  }
  validateReport(report)
  return report
}

function timestamp(value) {
  const time = typeof value === 'string' ? Date.parse(value) : NaN
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN
}

function readMacPreflight(report, history) {
  if (report?.os !== 'macos' || !Number.isSafeInteger(report.sequence) ||
      report.sequence < 1 || report.sequence !== history?.sequence || !history.preflight) return null
  const { receivedAt, ...preflight } = history.preflight
  if (receivedAt !== report.receivedAt || !Number.isFinite(timestamp(receivedAt)) ||
      !validPreflight(report.os, preflight)) return null
  return preflight
}

function projectPermission(status, previous) {
  if (previous === undefined) return { status, change: 'incomparable' }
  if (status === previous) return { status, change: 'same' }
  if (status === 'denied' && previous === 'granted') return { status, change: 'revoked' }
  if (status === 'granted' && (previous === 'denied' || previous === 'restart-required')) {
    return { status, change: 'recovered' }
  }
  return { status, change: 'changed' }
}

// Read one authorized registry detail with preflight history enabled. Both
// history rows are scoped to its current binding and enrollment generation.
export function projectMacPermissionReport(device, asOf = new Date().toISOString()) {
  const generation = device.enrollment?.generation
  if (device.os !== 'macos' || !Number.isSafeInteger(generation) || generation < 1) return null
  const unknown = {
    generation, receivedAt: null,
    screen: projectPermission('unknown'), input: projectPermission('unknown'),
  }
  const age = timestamp(asOf) - timestamp(device.lastReportAt)
  if (device.reportState !== 'normal' || device.collectionOutage || device.reportSuspended ||
      !(age >= 0 && age <= reportDelayMs)) return unknown

  const [latest, previous] = device.recentReports ?? []
  const [currentHistory, previousHistory] = device.preflightHistory ?? []
  const current = readMacPreflight(latest, currentHistory)
  if (!current || !device.preflight || latest.receivedAt !== device.lastReportAt ||
      device.preflight.receivedAt !== latest.receivedAt ||
      !Object.keys(current).every(key => current[key] === device.preflight[key])) return unknown

  if (previous && timestamp(previous.receivedAt) > timestamp(latest.receivedAt)) return unknown
  const baseline = previous && latest.sequence === previous.sequence + 1
    ? readMacPreflight(previous, previousHistory) : null
  return {
    generation,
    receivedAt: latest.receivedAt,
    screen: projectPermission(current.screen, baseline?.screen),
    input: projectPermission(current.input, baseline?.input),
  }
}
