import { isDeepStrictEqual } from 'node:util'
import {
  composeMacPermissionReport, projectMacPermissionReport,
} from './mac-permission-report.mjs'
import { fail, validateReport } from './registry/validation.mjs'

const statuses = ['granted', 'denied', 'restart-required', 'unknown']

function permissionStatus(value) {
  if (typeof value === 'boolean') return value ? 'granted' : 'unknown'
  return statuses.includes(value) ? value : undefined
}

// Hand off a native boolean precheck or an explicit diagnostic using the same
// preflight status vocabulary, always in the existing registry report format.
export function composeMacPermissionStatusReport(body, common, check) {
  const screen = permissionStatus(check?.screen)
  const input = permissionStatus(check?.input)
  if (!screen || !input) fail(400, 'invalid-report')
  if (typeof check.screen === 'boolean' && typeof check.input === 'boolean') {
    return composeMacPermissionReport(body, common, check)
  }
  const report = {
    ...body,
    os: 'macos',
    preflight: {
      arch: common?.arch,
      space: common?.space,
      requiredMiB: common?.requiredMiB,
      screen,
      input,
    },
  }
  validateReport(report)
  return report
}

function storedPreflight(history, sequence) {
  const value = history?.find(row => row.sequence === sequence)?.preflight
  if (!value) return null
  const { receivedAt, ...preflight } = value
  return receivedAt ? preflight : null
}

// Availability changes only after this process observes a fresh report accepted
// by the persisted registry. A reopened process starts without availability.
export function createMacPermissionTransition({ registry, admin, device }) {
  if (!registry || typeof registry.report !== 'function' || typeof registry.detail !== 'function' ||
      !admin || !device || typeof device.id !== 'string' ||
      typeof device.fingerprint !== 'string' || !Number.isSafeInteger(device.generation) ||
      device.generation < 1) {
    throw new TypeError('Invalid mac permission transition')
  }
  const { id, fingerprint, generation, site } = device
  let fresh = null

  function inScope(detail) {
    return detail.id === id && detail.enrollment?.generation === generation &&
      (site === undefined || detail.site?.id === site)
  }

  function snapshot() {
    const detail = registry.detail(admin, id, false, false, false, false, true).device
    const latest = detail.recentReports?.[0] ?? null
    return { detail, latest, projection: projectMacPermissionReport(detail) }
  }

  function state() {
    const { detail, latest, projection } = snapshot()
    const diagnosis = {
      screen: projection?.screen?.status ?? 'unknown',
      input: projection?.input?.status ?? 'unknown',
    }
    const changes = {
      screen: projection?.screen?.change ?? 'incomparable',
      input: projection?.input?.change ?? 'incomparable',
    }
    const active = fresh !== null && projection !== null && inScope(detail) &&
      latest?.sequence === fresh.sequence && detail.preflightHistory?.[0]?.sequence === fresh.sequence &&
      projection.generation === fresh.generation && projection.receivedAt === fresh.receivedAt
    return {
      generation,
      awaitingReport: fresh === null,
      confirmed: fresh === null ? null : { ...fresh },
      diagnosis,
      changes,
      availability: {
        viewing: Boolean(active && diagnosis.screen === 'granted'),
        input: Boolean(active && diagnosis.input === 'granted'),
      },
      // Preflight status is diagnostic evidence, never proof of actual use.
      actualUse: { viewing: 'unverified', input: 'unverified' },
    }
  }

  function submit(report) {
    const reject = (reason, extra = {}) => ({ accepted: false, reason, ...extra, state: state() })
    if (report === null || typeof report !== 'object' || Array.isArray(report)) {
      return reject('invalid-report')
    }
    if (report.id !== id || report.os !== 'macos') return reject('invalid-report')
    if (report.generation !== generation) return reject('stale-generation')
    if (!Number.isSafeInteger(report.sequence) || report.sequence < 1) return reject('invalid-report')
    const { detail: before, latest } = snapshot()
    if (!inScope(before)) return reject('unconfirmed')
    const baseline = latest?.sequence ?? 0
    if (report.sequence === baseline) return reject('duplicate-report')
    if (report.sequence < baseline) return reject('out-of-order-report')
    try {
      registry.report(fingerprint, report)
    } catch (error) {
      return reject('registry-rejected', { status: error?.status, code: error?.code })
    }
    const { detail, latest: saved } = snapshot()
    const history = detail.preflightHistory?.find(row => row.sequence === report.sequence)
    const submitted = Object.hasOwn(report, 'preflight') ? report.preflight : null
    if (!inScope(detail) || !saved || saved.sequence !== report.sequence || saved.receivedAt !== detail.lastReportAt ||
        history?.sequence !== report.sequence ||
        !isDeepStrictEqual(storedPreflight(detail.preflightHistory, report.sequence), submitted)) {
      return reject('unconfirmed')
    }
    fresh = {
      generation,
      sequence: report.sequence,
      receivedAt: saved.receivedAt,
    }
    return { accepted: true, state: state() }
  }

  return { state, submit }
}
