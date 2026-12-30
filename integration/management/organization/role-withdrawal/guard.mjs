import { fail, isDeviceId } from '../../registry/validation.mjs'
import { validPrincipal, validTime } from '../session.mjs'

const maxAge = 300_000
const required = ['member.read', 'role.manage']

export const eligiblePermissions = Object.freeze([
  'device.read', 'session.run', 'export', 'member.assign',
  'member.edit', 'policy.release', 'request.approve',
])
const eligible = new Set(eligiblePermissions)

function current(principal, organizationId, now) {
  return validPrincipal(principal, organizationId, now) &&
    principal.syncedAt <= now && now - principal.syncedAt <= maxAge
}

function permitted(options) {
  if (options === null || typeof options !== 'object') return false
  const { organizationId, actor, target, login, now, permission } = options
  if (!isDeviceId(organizationId) || !validTime(now)) return false
  if (!current(actor, organizationId, now) || !current(target, organizationId, now)) return false
  if (actor.id === target.id ||
      (actor.issuer === target.issuer && actor.subject === target.subject)) return false
  if (actor.role !== 'admin' || actor.source !== 'oidc' ||
      !required.every(value => actor.permissions.includes(value)) ||
      (actor.mfa !== undefined && actor.mfa !== true)) return false
  if (target.role !== 'viewer' || target.sites.length === 0 || target.groups.length === 0 ||
      !target.sites.every(site => actor.sites.includes(site)) ||
      !target.groups.every(group => actor.groups.includes(group))) return false
  if (login === null || typeof login !== 'object' || login.mfa !== true ||
      login.organizationId !== organizationId ||
      login.issuer !== actor.issuer || login.subject !== actor.subject ||
      typeof login.sessionRevision !== 'string' || login.sessionRevision.trim() === '') {
    return false
  }
  if (permission === undefined) return true
  return eligible.has(permission) && actor.permissions.includes(permission) &&
    target.permissions.includes(permission)
}

export function guardWithdrawal(options) {
  let allowed = false
  try {
    allowed = permitted(options) === true
  } catch {
    allowed = false
  }
  if (!allowed) fail(403, 'organization-role-denied')
  return true
}
