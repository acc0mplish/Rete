import { reportState } from './bulk-preflight.mjs'

const policyChangeConditions = new Set(['lower', 'changed', 'incomparable'])
const policyComparisonConditions = new Set(['same', 'different', 'unverified'])
const policyReports = new Set(['terminal', 'clipboard.text-image'].flatMap(module =>
  ['allow', 'approval_required', 'deny', 'unknown', ...policyChangeConditions, ...policyComparisonConditions]
    .map(action => `${module}:${action}`),
))

export function isPolicyChangeCondition(condition) {
  return policyChangeConditions.has(condition)
}

export function isPolicyComparisonCondition(condition) {
  return policyComparisonConditions.has(condition)
}

export function validPolicyReport(value) {
  return value === null || policyReports.has(value)
}

export function policyObservationEligible(saved, asOf, outages) {
  return !saved.report_suspended && !outages.has(saved.site) && reportState(saved, asOf) === 'normal'
}

export function readPolicyEvidence(saved, asOf, outages, readMany) {
  const ids = policyObservationEligible(saved, asOf, outages) ? [saved.id] : []
  return {
    terminal: readMany(ids, 'terminal').get(saved.id) ?? null,
    'clipboard.text-image': readMany(ids, 'clipboard.text-image').get(saved.id) ?? null,
  }
}
