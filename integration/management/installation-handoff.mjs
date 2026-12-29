import { createInstallationAccess } from './registry/installation-access.mjs'

// Synthetic report-watch only. Record the effect synchronously in local test state.
export function createInstallationHandoff(db, registry, organizationId, recordLocalEffect) {
  if (typeof recordLocalEffect !== 'function') throw new TypeError('Expected a local effect recorder')
  const authority = createInstallationAccess(db, registry, organizationId)
  return {
    verify: authority.verify,
    dispatch: ticket => authority.dispatch(ticket, recordLocalEffect),
  }
}
