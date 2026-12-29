import { exactFields } from './software-snapshot.mjs'

export const isPatchTime = value => Number.isSafeInteger(value) && value >= 0

const failureCodes = new Set(['verification-failed', 'report-check-failed'])
const activities = new Set(['active', 'idle', 'unknown'])
const evidenceFields = ['deviceId', 'generation', 'productId', 'version', 'observedAt', 'approvalRevision',
  'failure', 'recheckRequired', 'rebootDeferred', 'activity']

// Optional synthetic evidence has the same binding as the comparison that it describes.
export function readPatchState(evidence, binding) {
  const unknown = { failure: null, recheck: 'unknown', reboot: 'unknown', activity: 'unknown' }
  if (!exactFields(evidence, evidenceFields) ||
      !Object.entries(binding).every(([key, value]) => evidence[key] === value) ||
      (evidence.failure !== null && !failureCodes.has(evidence.failure)) ||
      typeof evidence.recheckRequired !== 'boolean' || typeof evidence.rebootDeferred !== 'boolean' ||
      !activities.has(evidence.activity)) return unknown

  return {
    failure: evidence.failure,
    recheck: evidence.recheckRequired ? 'required' : 'none',
    reboot: evidence.rebootDeferred ? 'deferred' : 'none',
    activity: evidence.activity,
  }
}
