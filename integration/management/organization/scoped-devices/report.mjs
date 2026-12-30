import { types } from 'node:util'
import { fail, validVersionTargets } from '../../registry/validation.mjs'

const observedStates = ['normal', 'delayed', 'long-unreported']
const emptyStates = ['never-reported', 'suspended', 'unavailable']

export function exactDataFields(value, ...fields) {
  return value !== null && typeof value === 'object' && !types.isProxy(value) &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === fields.length && fields.every(field => {
      const descriptor = Object.getOwnPropertyDescriptor(value, field)
      return descriptor?.enumerable === true && Object.hasOwn(descriptor, 'value')
    })
}

function stale() {
  fail(409, 'device-scope-stale')
}

function emptyReport(state) {
  return { state, os: null, version: null, lastReportAt: null }
}

export function projectReport(report, checkedAt) {
  if (!exactDataFields(report, 'state', 'os', 'version', 'lastReportAt')) stale()
  const { state, os, version, lastReportAt } = report
  if (emptyStates.includes(state)) {
    if (os !== null || version !== null || lastReportAt !== null) stale()
  } else {
    const receivedAt = typeof lastReportAt === 'string' ? Date.parse(lastReportAt) : NaN
    if (!observedStates.includes(state) || typeof os !== 'string' ||
        !validVersionTargets({ [os]: version }) || !Number.isFinite(receivedAt) ||
        new Date(receivedAt).toISOString() !== lastReportAt || receivedAt > checkedAt) stale()
  }
  return Object.freeze({ state, os, version, lastReportAt })
}

export function registryReport(device, checkedAt) {
  const { reportControl, collectionOutage, reportState, os, version, lastReportAt } = device
  if (reportControl.suspended === true) return Object.freeze(emptyReport('suspended'))
  if (reportControl.suspended === undefined || collectionOutage !== null ||
      reportState === 'pending' || reportState == null || lastReportAt === undefined) {
    return Object.freeze(emptyReport('unavailable'))
  }
  if (reportControl.suspended !== false) stale()
  if (reportState === 'never-reported') {
    if (lastReportAt !== null) stale()
    return Object.freeze(emptyReport('never-reported'))
  }
  if (!observedStates.includes(reportState)) stale()
  if (lastReportAt === null || os == null || version == null) {
    return Object.freeze(emptyReport('unavailable'))
  }
  return projectReport({ state: reportState, os, version, lastReportAt }, checkedAt)
}
