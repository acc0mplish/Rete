import { isDeviceId, isSiteId } from '../registry/validation.mjs'

const actions = new Set([
  'member.read', 'member.assign', 'member.edit', 'device.read', 'session.run',
  'policy.release', 'request.approve', 'export', 'role.manage', 'report.manage',
])
const reads = new Set(['member.read', 'device.read'])

export function validActor(actor, now) {
  return Boolean(actor && actor.enabled === true &&
    (actor.role === 'admin' || actor.role === 'viewer') &&
    typeof actor.mfa === 'boolean' && (actor.role !== 'admin' || actor.mfa === true) &&
    ['oidc', 'ldap', 'local'].includes(actor.source) &&
    isDeviceId(actor.organizationId) && isDeviceId(actor.id) &&
    [actor.issuer, actor.subject, actor.revision].every(value => typeof value === 'string' && value.length > 0) &&
    typeof actor.label === 'string' &&
    Number.isSafeInteger(now) && Number.isSafeInteger(actor.syncedAt) &&
    actor.syncedAt > 0 && actor.syncedAt <= now &&
    validList(actor.permissions, action => actions.has(action)) &&
    validList(actor.sites, isSiteId) && validList(actor.groups, isDeviceId))
}

function validList(list, validate) {
  return Array.isArray(list) && [...list].every(validate)
}

export function can(actor, target, now) {
  try {
    return Boolean(validActor(actor, now) && target &&
      target.organizationId === actor.organizationId &&
      isSiteId(target.siteId) && isDeviceId(target.groupId) &&
      actor.sites.includes(target.siteId) && actor.groups.includes(target.groupId) &&
      actions.has(target.action) && actor.permissions.includes(target.action) &&
      (reads.has(target.action) || now - actor.syncedAt <= 300_000))
  } catch {
    return false
  }
}
