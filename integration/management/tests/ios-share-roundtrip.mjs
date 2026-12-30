import { readFileSync } from 'node:fs'
import { createMobileReportRegistry } from '../registry/mobile-report.mjs'

export function loadIOSShareRoundtrip(path) {
  const reports = JSON.parse(readFileSync(path, 'utf8'))
  const target = {
    organizationId: 'synthetic-org', siteId: 'synthetic-site', deviceId: 'synthetic-ios', generation: 1
  }
  const current = {
    ...target, platform: 'ios', role: 'controller', observationEpoch: 1, shareGeneration: 1,
    deviceActive: true, observationAllowed: true, canInput: true
  }
  let now = 100_000
  const registry = createMobileReportRegistry({
    lookupCurrent: actor => ({
      ...current, canReport: actor === 'reporter', canRead: actor === 'viewer'
    }),
    clock: () => now
  })
  return {
    reports, current, advance: millis => { now += millis },
    ingest: report => registry.ingest('reporter', report),
    read: () => registry.read('viewer', target),
    allowsInput: () => registry.allowsInput('viewer', target)
  }
}
