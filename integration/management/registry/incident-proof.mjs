import { freshReportMs, requiredHealthyReports } from './incident-tracker.mjs'

export const safeId = value =>
  typeof value === 'string' && value.length >= 1 && value.length <= 64 && !/[^A-Za-z0-9_-]/.test(value)
const scopeLabel = value => typeof value === 'string' && value.length > 0 && !value.includes('\0')

export function currentGrant(resolve, ref) {
  const resolved = resolve(ref)
  const { role, organization, actor, login, sites } = resolved ?? {}
  const allowed = Array.isArray(sites) ? Array.from(sites) : null
  if (role !== 'admin' || !scopeLabel(organization) || !safeId(actor) ||
      (login !== undefined && !scopeLabel(login)) || !allowed?.every(scopeLabel)) {
    throw new Error('incident-forbidden')
  }
  // Static grants without a login key are valid only for that exact grant object.
  return { organization, sites: new Set(allowed), actor, login: login ?? resolved }
}

export const covers = (grant, incident) =>
  grant.organization === incident.organization && grant.sites.has(incident.site)

export function recoveryFor(readRecovery, incident, at) {
  const { organization, site, deviceId, source } = incident
  const proof = readRecovery(source === 'device'
    ? { organization, site, deviceId, at }
    : { organization, site, deviceId, at, source })
  if (proof?.organization !== organization || proof?.site !== site) return null
  if (source === 'device' ? proof.deviceId !== deviceId : proof.source !== source) return null
  return proof
}

export function recovered(incident, proof, at) {
  if (!proof) return false
  if (incident.source !== 'device') return proof.recovered === true
  const reportedAt = Date.parse(proof.latest?.at)
  const causeAt = Date.parse(proof.cause?.at)
  return proof.collection === 'available' && proof.state === 'resolved' && proof.resolved === true &&
    Number.isSafeInteger(proof.healthyStreak) && proof.healthyStreak >= requiredHealthyReports &&
    proof.cause?.source === 'indicator' && proof.cause.recovered === true &&
    proof.latest?.healthy === true && proof.cause.generation === proof.latest.generation &&
    causeAt <= reportedAt && reportedAt >= incident.openedAt &&
    reportedAt <= at && at - reportedAt <= freshReportMs
}
