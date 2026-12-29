import { fail } from './validation.mjs'

export function createStoredReportBindingVerifier(checkActiveBinding) {
  return (saved, stored) => {
    if (!stored || stored.id !== saved.id || stored.generation !== saved.generation ||
        stored.fingerprint !== saved.fingerprint || stored.site !== saved.site ||
        stored.binding !== saved.binding || stored.report_suspended !== saved.report_suspended ||
        stored.report_control_revision !== saved.report_control_revision) {
      fail(503, 'unavailable')
    }
    checkActiveBinding(stored)
  }
}
