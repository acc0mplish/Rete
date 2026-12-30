import { fail, isDeviceId, isSiteId } from '../registry/validation.mjs'

export const permissions = Object.freeze([
  'member.read', 'member.assign', 'member.edit', 'device.read', 'session.run',
  'policy.release', 'request.approve', 'export', 'role.manage', 'report.manage',
])

const maxAge = 300_000

export function nonempty(value) {
  return typeof value === 'string' && value.trim().length > 0
}

export function validTime(value) {
  return Number.isSafeInteger(value) && value > 0
}

function validList(list, validItem) {
  return Array.isArray(list) && [...list].every(validItem) && new Set(list).size === list.length
}

export function validPrincipal(principal, organizationId, now) {
  return principal?.organizationId === organizationId && principal.enabled === true &&
    isDeviceId(principal.id) && nonempty(principal.issuer) && nonempty(principal.subject) &&
    nonempty(principal.label) && ['admin', 'viewer'].includes(principal.role) &&
    ['oidc', 'ldap', 'local'].includes(principal.source) && nonempty(principal.revision) &&
    validTime(principal.syncedAt) && principal.syncedAt <= now &&
    validList(principal.permissions, permission => permissions.includes(permission)) &&
    validList(principal.sites, isSiteId) && validList(principal.groups, isDeviceId)
}

export function requireFresh(actor, now) {
  if (!validTime(now) || now < actor.syncedAt || now - actor.syncedAt > maxAge) {
    fail(409, 'directory-stale')
  }
}

export function createSessions({ organizationId, directory, authenticate, clock }) {
  const sessions = new WeakMap()

  async function loginFor(req) {
    let login
    try {
      login = await authenticate(req)
    } catch {
      fail(401, 'organization-login-required')
    }
    if (!nonempty(login?.issuer) || !nonempty(login.subject) ||
        !nonempty(login.sessionRevision) || typeof login.mfa !== 'boolean' ||
        (login.organizationId !== undefined && login.organizationId !== organizationId)) {
      fail(401, 'organization-login-required')
    }
    return login
  }

  function readPrincipal({ issuer, subject, mfa, sessionRevision }) {
    let principal
    try {
      principal = directory.resolve({ issuer, subject })
    } catch {
      fail(403, 'organization-membership-required')
    }
    const now = clock()
    if (!validTime(now) || !validPrincipal(principal, organizationId, now) ||
        principal.issuer !== issuer || principal.subject !== subject ||
        (principal.role === 'admin' && !mfa)) {
      fail(403, 'organization-membership-required')
    }
    const actor = Object.freeze({
      organizationId, issuer, subject, mfa, sessionRevision,
      id: principal.id, label: principal.label, role: principal.role, source: principal.source,
      enabled: true, revision: principal.revision, syncedAt: principal.syncedAt,
      permissions: Object.freeze([...principal.permissions]),
      sites: Object.freeze([...principal.sites]),
      groups: Object.freeze([...principal.groups]),
    })
    return { actor, sessionRevision, stamp: JSON.stringify([
      sessionRevision, actor.id, issuer, subject, mfa, actor.role, actor.source, actor.revision,
      actor.permissions, actor.sites, actor.groups,
    ]) }
  }

  return Object.freeze({
    async open(req) {
      const current = readPrincipal(await loginFor(req))
      const token = Object.freeze(Object.create(null))
      sessions.set(token, { req, stamp: current.stamp })
      return token
    },

    async current(token) {
      const saved = sessions.get(token)
      if (!saved) fail(401, 'organization-session-invalid')
      try {
        const current = readPrincipal(await loginFor(saved.req))
        if (sessions.get(token) !== saved || current.stamp !== saved.stamp) {
          fail(401, 'organization-session-changed')
        }
        function resolveActor() {
          const latest = readPrincipal(current.actor)
          if (sessions.get(token) !== saved || latest.stamp !== saved.stamp) {
            fail(401, 'organization-session-changed')
          }
          return latest.actor
        }
        return { sessionRevision: current.sessionRevision, resolveActor }
      } catch (error) {
        sessions.delete(token)
        throw error
      }
    },

    async close(token) {
      const saved = sessions.get(token)
      if (!saved) fail(401, 'organization-session-invalid')
      sessions.delete(token)
      const current = readPrincipal(await loginFor(saved.req))
      if (current.stamp !== saved.stamp) fail(401, 'organization-session-changed')
    },
  })
}
