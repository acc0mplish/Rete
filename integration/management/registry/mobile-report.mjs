import { types } from 'node:util'
import { currentBinding, exactRecord, targetKeys, utcMillis, validTarget } from './mobile-binding.mjs'
import { projectMobileRole, validReport } from './mobile-state.mjs'

const maxBindings = 1_024

// Each entry retains its replay fences for the lifetime of this synthetic registry.
export function createMobileReportRegistry({ lookupCurrent, clock = Date.now }) {
  const entries = new Map()

  function resolve(actor, target, operation) {
    const current = currentBinding(lookupCurrent, actor, target)
    if (!current) return null

    const key = JSON.stringify([target.organizationId, target.siteId, target.deviceId])
    let entry = entries.get(key)
    if (entry && (entry.generation > current.generation ||
        (entry.generation === current.generation && entry.epoch > current.observationEpoch))) return null
    if (!entry && entries.size >= maxBindings) return null

    if (entry?.generation !== current.generation) {
      entry = { generation: current.generation, epoch: 0, sequence: 0, endedShare: 0 }
    }
    if (entry.epoch !== current.observationEpoch) {
      entry = { ...entry, epoch: current.observationEpoch, sequence: 0, sample: null, closed: false }
    }
    // Trusted reads advance the fence even before a replacement sample arrives.
    entries.set(key, entry)
    if (current.observationAllowed !== true || current.deviceActive !== true) {
      entry.closed = true
      entry.sample = null
      return null
    }
    if (entry.closed || current[operation] !== true) return null

    return { key, entry, current }
  }

  function ingest(actor, input) {
    if (types.isProxy(input) || !validReport(input)) return false
    // All accepted fields are primitive own data properties. Copy before callbacks.
    const report = Object.freeze({ ...input })
    const resolved = resolve(actor, report, 'canReport')
    if (!resolved) return false
    const { key, entry, current } = resolved
    const receivedAt = clock()
    if (report.observationEpoch !== entry.epoch || report.platform !== current.platform ||
        report.role !== current.role || report.sequence <= entry.sequence) return false

    if (report.role === 'share' && (report.shareGeneration !== current.shareGeneration ||
        report.shareGeneration <= entry.endedShare)) return false

    const endedShare = report.phase === 'stopped' ? report.shareGeneration : entry.endedShare
    const inactive = report.role === 'share' && (report.platform === 'ios' ? report.phase !== 'running' :
      report.phase !== 'sharing' || !report.resumed || report.accessibility !== 'enabled')
    const floor = (inactive ? entry.sample?.latestRead : entry.sample?.receivedAt) ?? entry.floor ?? 0
    if (!utcMillis(receivedAt) || receivedAt < floor) {
      // Consume the sequence and any stop even when its receipt time is unusable.
      entries.set(key, { ...entry, sequence: report.sequence, sample: null, floor, endedShare })
      return false
    }
    const sample = { report, receivedAt, latestRead: receivedAt }
    entries.set(key, { ...entry, sequence: report.sequence, sample, endedShare })
    return true
  }

  function readCurrent(actor, target, requiresInputGrant) {
    if (!exactRecord(target, targetKeys) || !validTarget(target)) return null
    const resolved = resolve(actor, target, 'canRead')
    if (!resolved) return null
    const { entry, current } = resolved
    if (requiresInputGrant && (current.platform !== 'android' || current.canInput !== true)) return null

    const now = clock()
    if (!entry.sample || !utcMillis(now) || now < entry.sample.receivedAt) return null

    const { report, receivedAt } = entry.sample
    if (!targetKeys.every(key => report[key] === current[key] && report[key] === target[key]) ||
        report.platform !== current.platform || report.role !== current.role ||
        (report.role === 'share' && report.shareGeneration !== current.shareGeneration)) return null
    // Only an accepted replacement sample may reset observed age.
    entry.sample.latestRead = Math.max(entry.sample.latestRead, now)
    return projectMobileRole(report, receivedAt, entry.sample.latestRead)
  }

  function read(actor, target) {
    return readCurrent(actor, target, false)
  }

  function allowsInput(actor, target) {
    const state = readCurrent(actor, target, true)
    return state?.role === 'share' && state.display === 'active' && state.input === 'enabled'
  }

  return Object.freeze({ ingest, read, allowsInput })
}
