import { isDeepStrictEqual } from 'node:util'
import { probePlatform, validatePreflightProbe } from './probe-platform.mjs'
import { featureStatuses, validFeatureQuery } from './registry/features.mjs'
import { validPreflight } from './registry/preflight.mjs'
import { reportDelayMs } from './registry/report-recovery.mjs'
import { isDeviceId } from './registry/validation.mjs'

const platforms = new Set(['windows', 'macos', 'linux'])
const driverModule = 'display.virtual'
const moduleIds = ['terminal', 'clipboard.text-image', 'core.host']
const measuredStatuses = ['enough', 'insufficient', 'unknown']

function projectModules(reported, driver) {
  const modules = Object.fromEntries(moduleIds.map(id => {
    const status = reported?.[id]
    return [id, typeof status === 'string' && validFeatureQuery(id, status) ? status : 'unknown']
  }))
  const reportedDriverModule = reported?.[driverModule]
  const moduleStatus = featureStatuses.includes(reportedDriverModule) && reportedDriverModule !== 'not-applicable'
    ? reportedDriverModule : 'unknown'
  modules[driverModule] = moduleStatus
  if (driver === 'missing' && ['available', 'unknown'].includes(moduleStatus)) {
    modules[driverModule] = 'permission-required'
  } else if (driver === 'unknown' && moduleStatus === 'available') {
    modules[driverModule] = 'unknown'
  }
  return modules
}

function reportSnapshot({ os, status, preflight, optionalDriver, modules }) {
  return { os, status, preflight, optionalDriver, modules }
}

function currentReceipt(receivedAt, now, previous) {
  if (typeof receivedAt !== 'string' || receivedAt.length !== 24 ||
      (previous && receivedAt < previous.receivedAt)) return false
  const age = now - Date.parse(receivedAt)
  return Number.isFinite(age) && new Date(receivedAt).toISOString() === receivedAt &&
    age >= 0 && age <= reportDelayMs
}

function currentEvidence(row, requiredMiB, now, previous) {
  if (!measuredStatuses.includes(row.status) || !row.preflight) return null
  const { receivedAt, ...evidence } = row.preflight
  if (!currentReceipt(receivedAt, now, previous) ||
      !validPreflight(row.os, evidence) || evidence.space !== row.status ||
      evidence.requiredMiB !== requiredMiB) return null
  if (receivedAt === previous?.receivedAt && !isDeepStrictEqual(previous.report, reportSnapshot(row))) {
    return null
  }
  return row.preflight
}

function platformReady(os, evidence) {
  if (!evidence || evidence.arch === 'other') return false
  if (os === 'windows') {
    return evidence.install !== 'unknown' && ['running', 'not-applicable'].includes(evidence.service) &&
      evidence.tray === 'running' && evidence.session === 'active'
  }
  if (os === 'macos') return evidence.screen === 'granted' && evidence.input === 'granted'
  return ['x11', 'wayland'].includes(evidence.session) &&
    evidence.capture === 'available' && evidence.input === 'available'
}

function assess(target, row, measured, evidence) {
  const { id, generation, os, requiredMiB } = target
  const platform = platformReady(os, evidence) ? 'supported' : 'unknown'
  const space = measured?.space ?? evidence?.space ?? 'unknown'
  const reasons = []
  if (space === 'insufficient') reasons.push('free-install-space')
  if (space === 'unknown') reasons.push('measure-install-space')
  if (!evidence) reasons.push('refresh-preflight-report')
  if (evidence && platform === 'unknown') reasons.push('verify-platform')
  const optionalDriver = evidence && ['present', 'missing'].includes(row.optionalDriver)
    ? row.optionalDriver : 'unknown'

  return {
    id, generation, os, requiredMiB, space, platform, evidence, reasons,
    status: space === 'insufficient' ? 'blocked' : reasons.length ? 'unknown' : 'ready',
    connectionStatus: row.connectionStatus ?? 'unknown',
    optionalDriver,
    modules: projectModules(evidence ? row.modules : undefined, optionalDriver),
  }
}

// readScopedSnapshot synchronously returns a fresh, authorized bulk preflight projection.
// Each item may carry same-report modules and optionalDriver evidence plus connectionStatus.
// localProbe may name only the device on which this process is running.
export function createInstallPreflightRunner({
  targets, scopeRevision, readScopedSnapshot, localProbe, readSpace,
}) {
  const selection = targets.map(({ id, generation, os, requiredMiB }) => ({ id, generation, os, requiredMiB }))
  const ids = new Set(selection.map(({ id }) => id))
  if (!selection.length || ids.size !== selection.length || scopeRevision == null ||
      typeof readScopedSnapshot !== 'function' ||
      selection.some(({ id, generation, os, requiredMiB }) =>
        !isDeviceId(id) || !Number.isSafeInteger(generation) || generation < 1 ||
        !platforms.has(os) || !Number.isSafeInteger(requiredMiB) || requiredMiB < 1 || requiredMiB > 1048576) ||
      (localProbe && !ids.has(localProbe.id))) throw new TypeError('Invalid install preflight selection')

  const local = localProbe && { id: localProbe.id, directory: localProbe.directory }
  const receipts = new Map()
  let retired = false
  let latestRun = 0

  function readSelection() {
    if (retired) return null
    const snapshot = readScopedSnapshot()
    if (snapshot?.scopeRevision !== scopeRevision || !Array.isArray(snapshot.items)) return null
    const byId = new Map()
    for (const item of snapshot.items) {
      if (!ids.has(item?.id)) continue
      if (byId.has(item.id)) return null
      byId.set(item.id, structuredClone(item))
    }
    const now = Date.now()
    let complete = true
    for (const { id, generation, os, requiredMiB } of selection) {
      const row = byId.get(id)
      const previous = receipts.get(id)
      if (row?.generation !== generation) {
        complete = false
        if (Number.isSafeInteger(row?.generation) && row.generation > generation) retired = true
        if (previous) previous.report = null
        continue
      }
      // Both reads advance history, even when the selection changes before admission.
      const evidence = row.os === os && currentEvidence(row, requiredMiB, now, previous)
      if (evidence) {
        receipts.set(id, { receivedAt: evidence.receivedAt, report: structuredClone(reportSnapshot(row)) })
        continue
      }
      let receivedAt = previous?.receivedAt
      for (const candidate of [row.preflight?.receivedAt, row.versionEvidence?.receivedAt]) {
        if (currentReceipt(candidate, now, previous) && (!receivedAt || candidate > receivedAt)) {
          receivedAt = candidate
        }
      }
      if (receivedAt) receipts.set(id, { receivedAt, report: null })
    }
    return complete ? byId : null
  }

  return async function runInstallPreflight({ signal } = {}) {
    const run = ++latestRun
    const discard = reason => ({ status: reason, items: [], eligibleIds: [] })
    if (signal?.aborted) return discard('cancelled')
    const initial = readSelection()
    if (!initial) return discard('stale')

    let measured
    if (local) {
      const target = selection.find(({ id }) => id === local.id)
      const row = initial.get(local.id)
      if (row.os === target.os && currentEvidence(row, target.requiredMiB, Date.now(), receipts.get(local.id))) {
        const config = await validatePreflightProbe({
          directory: local.directory, requiredMiB: target.requiredMiB,
        }).catch(() => null)
        if (signal?.aborted) return discard('cancelled')
        if (run !== latestRun) return discard('stale')
        const evidence = config && await probePlatform(target.os, config, { readSpace })
        measured = validPreflight(target.os, evidence) ? evidence : { space: 'unknown' }
      }
    }
    if (signal?.aborted) return discard('cancelled')
    if (run !== latestRun) return discard('stale')
    const current = readSelection()
    if (!current || !isDeepStrictEqual(initial, current)) return discard('stale')

    const now = Date.now()
    const items = selection.map(target => {
      const row = current.get(target.id)
      const previous = receipts.get(target.id)
      const evidence = row.os === target.os
        ? currentEvidence(row, target.requiredMiB, now, previous) : null
      if (!evidence && previous) previous.report = null
      return assess(target, row, evidence && target.id === local?.id ? measured : undefined, evidence)
    })
    return {
      status: 'checked', items,
      eligibleIds: items.filter(item => item.status === 'ready').map(item => item.id),
    }
  }
}
