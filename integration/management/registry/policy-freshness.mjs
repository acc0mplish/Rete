import { digest, isDigest, policyApply, policySource, positive } from './policy-review.mjs'
import { fail } from './validation.mjs'

const retentionSeconds = 72 * 60 * 60
const reportWindow = 180_000
const riskyModules = new Set(['terminal', 'files.manager', 'net.port-forward', 'automation.mcp', 'media.mic'])
const actions = new Set(['allow', 'deny', 'approval_required', 'read_only', 'time_limited'])
const modules = new Set([...riskyModules, 'clipboard.text-image', 'session.view-only'])

function receiptTime(value) {
  if (typeof value !== 'string' || value.length !== 24) return NaN
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value ? time : NaN
}

function age(now, then) {
  return Math.floor(now / 1000) - Math.floor(then / 1000)
}

function currentIssue(snapshot, organizationId, device, now) {
  const { manifest, audit, digest: key } = snapshot ?? {}
  if (!manifest || !isDigest(key) || digest(manifest) !== key ||
      manifest.organizationId !== organizationId || manifest.source !== policySource ||
      manifest.apply !== policyApply || !positive(manifest.version) ||
      !positive(manifest.notBefore) || !positive(manifest.expiresAt) ||
      audit?.version !== manifest.version || audit.digest !== key ||
      !isDigest(manifest.requester) || audit.requester !== manifest.requester ||
      !isDigest(audit.reviewer) || audit.reviewer === audit.requester ||
      !positive(audit.at) || audit.at < manifest.notBefore ||
      audit.at >= manifest.expiresAt || audit.at > now || !modules.has(manifest.draft?.module)) return null

  const targets = manifest.targets?.filter(target => target.id === device.id)
  if (targets?.length !== 1) return null
  const [target] = targets
  if (!positive(target.generation) || target.generation !== device.enrollment?.generation ||
      target.siteId !== device.site.id || target.groupId !== (device.group?.id ?? null) ||
      !actions.has(target.proposed)) return null

  return {
    version: manifest.version, module: manifest.draft.module, action: target.proposed,
    issuedAt: audit.at, expiresAt: manifest.expiresAt,
  }
}

function currentApplication(readVerifiedReport, identity, device, issued, now) {
  const received = receiptTime(device.lastReportAt)
  const latest = device.recentReports?.[0]
  if (device.reportState !== 'normal' || device.reportSuspended !== undefined ||
      device.reportControl?.suspended === true || device.collectionOutage !== null ||
      !positive(latest?.sequence) || latest.receivedAt !== device.lastReportAt ||
      !(received >= issued.issuedAt && received <= now && now - received <= reportWindow)) return null

  const report = readVerifiedReport({ ...identity, sequence: latest.sequence })
  if (!report || !Object.entries(identity).every(([key, value]) => report[key] === value) ||
      report.sequence !== latest.sequence || report.receivedAt !== device.lastReportAt || !positive(report.observedAt) ||
      report.observedAt < issued.issuedAt || report.observedAt > received ||
      !actions.has(report.action)) return null
  const syncedAt = report.revocationSyncedAt
  if (syncedAt !== null && (!positive(syncedAt) || syncedAt > report.observedAt)) return null

  return { action: report.action, receivedAt: report.receivedAt, revocationSyncedAt: syncedAt }
}

// Supply the current published snapshot and a verified latest installation report
// from trusted stores under a consistent read. Never pass request-body observations.
export function createPolicyFreshnessReader({ registry, readIssued, readVerifiedReport = () => null, clock = Date.now }) {
  return function readPolicyFreshness(member, id, expectedScopeRevision) {
    const access = registry.me(member)
    if (access.principal.role !== 'admin' || access.permissions.organization !== true) fail(403, 'forbidden')
    if (!isDigest(expectedScopeRevision) || access.scopeRevision !== expectedScopeRevision) fail(409, 'stale-session')
    const detail = registry.detail(member, id, true)
    if (detail.scopeRevision !== expectedScopeRevision) fail(409, 'stale-session')

    const { device } = detail
    const organizationId = access.organization.id
    const now = clock()
    if (!positive(now)) fail(503, 'unavailable')
    const scope = { scopeRevision: expectedScopeRevision, organizationId, deviceId: id,
      generation: device.enrollment?.generation ?? null }
    const snapshot = readIssued(scope)
    const issued = currentIssue(snapshot, organizationId, device, now)
    const applied = issued && currentApplication(readVerifiedReport, {
      ...scope, version: issued.version, module: issued.module, digest: snapshot.digest,
    }, device, issued, now)

    const expiry = !issued ? 'missing' : age(now, issued.expiresAt) > retentionSeconds ? 'stale' :
      age(now, issued.expiresAt) > 0 ? 'retained' : 'current'
    const syncedAt = applied?.revocationSyncedAt
    const revocation = syncedAt == null ? 'missing' : age(now, syncedAt) > retentionSeconds ? 'stale' : 'current'
    const stale = expiry === 'stale' || revocation === 'stale'
    const risk = issued && stale && (applied?.action ?? issued.action) === 'allow' && riskyModules.has(issued.module)
      ? 'policy_denied' : null
    return { ...detail, policyFreshness: { ...scope, issued, applied, expiry, revocation, risk } }
  }
}
