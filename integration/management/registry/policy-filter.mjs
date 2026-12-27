import { reportState } from './bulk-preflight.mjs'

const policyReports = new Set(['terminal', 'clipboard.text-image'].flatMap(module =>
  ['allow', 'approval_required', 'deny', 'unknown'].map(action => `${module}:${action}`),
))

export function validPolicyReport(value) {
  return value === null || policyReports.has(value)
}

export function policyObservationEligible(saved, asOf, outages) {
  return !saved.report_suspended && !outages.has(saved.site) && reportState(saved, asOf) === 'normal'
}
