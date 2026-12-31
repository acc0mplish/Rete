import { fail, isDeviceId, isSiteId } from '../registry/validation.mjs'

const permissions = new Set([
  'member.read', 'member.assign', 'member.edit', 'device.read', 'session.run',
  'policy.release', 'request.approve', 'export', 'role.manage', 'report.manage',
])

export function deny() {
  fail(403, 'recovery-denied')
}

export function nonblank(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function identityKey({ issuer, subject }) {
  return JSON.stringify([issuer, subject])
}

function explicitList(values, valid) {
  if (!Array.isArray(values)) deny()
  const copy = [...values]
  if (!copy.every(valid) || new Set(copy).size !== copy.length) deny()
  return Object.freeze(copy.sort())
}

export function principalSnapshot(row) {
  if (!row || typeof row !== 'object') deny()
  const {
    organizationId, id, issuer, subject, label, role, source, enabled,
    permissions: grants, sites, groups, revision, syncedAt,
  } = row
  if (!isDeviceId(organizationId) || !isDeviceId(id) || !nonblank(issuer) ||
      !nonblank(subject) || typeof label !== 'string' || !['admin', 'viewer'].includes(role) ||
      !['oidc', 'ldap', 'local'].includes(source) || typeof enabled !== 'boolean' ||
      !nonblank(revision) || !Number.isSafeInteger(syncedAt) || syncedAt <= 0) deny()
  return Object.freeze({
    organizationId, id, issuer, subject, label, role, source, enabled,
    permissions: explicitList(grants, grant => permissions.has(grant)),
    sites: explicitList(sites, isSiteId), groups: explicitList(groups, isDeviceId),
    revision, syncedAt,
  })
}

export function directorySnapshot(rows) {
  if (!Array.isArray(rows) || rows.length === 0) deny()
  const byId = new Map()
  const identities = new Set()
  for (const row of rows) {
    const principal = principalSnapshot(row)
    const key = identityKey(principal)
    if (byId.has(principal.id) || identities.has(key) ||
        (byId.size && principal.organizationId !== byId.values().next().value.organizationId)) deny()
    byId.set(principal.id, principal)
    identities.add(key)
  }
  return byId
}

export function samePrincipal(left, right) {
  return Boolean(left && right && JSON.stringify(left) === JSON.stringify(right))
}

export function sameGeneration(left, right) {
  return samePrincipal(left, { ...right, syncedAt: left.syncedAt }) && right.syncedAt >= left.syncedAt
}

export function current(principal, now) {
  return principal.enabled && principal.syncedAt <= now && now - principal.syncedAt <= 300_000
}

export function canManage(actor, target, now) {
  return current(actor, now) && current(target, now) && coversTarget(actor, target)
}

function coversTarget(actor, target) {
  return actor.enabled && actor.role === 'admin' && target.sites.length > 0 && target.groups.length > 0 &&
    actor.permissions.includes('role.manage') && actor.organizationId === target.organizationId &&
    target.sites.every(site => actor.sites.includes(site)) &&
    target.groups.every(group => actor.groups.includes(group))
}

export function canRetireAdministrator(active, targetId, now) {
  try {
    if (!Number.isSafeInteger(now) || now <= 0 || !isDeviceId(targetId)) return false
    const roster = directorySnapshot(active)
    const target = roster.get(targetId)
    return Boolean(target?.role === 'admin' && target.permissions.includes('role.manage') &&
      [...roster.values()].some(row => row.id !== targetId && canManage(row, target, now)))
  } catch {
    return false
  }
}
