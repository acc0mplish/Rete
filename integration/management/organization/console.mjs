import { fail, isDeviceId } from '../registry/validation.mjs'
import { createRegistryAccess } from './registry-access.mjs'
import { summarizeReportedPage } from './fleet-summary.mjs'
import { createSessions, requireFresh, validPrincipal, validTime } from './session.mjs'

function withinScope(actor, member) {
  return Array.isArray(member.sites) && member.sites.length > 0 &&
    member.sites.every(site => actor.sites.includes(site)) &&
    Array.isArray(member.groups) && member.groups.length > 0 &&
    member.groups.every(group => actor.groups.includes(group))
}

export function createOrganizationConsole({ organizationId, directory, authenticate, registry, inventory, clock }) {
  if (!isDeviceId(organizationId)) fail(400, 'invalid-organization')
  const sessions = createSessions({ organizationId, directory, authenticate, clock })
  const access = createRegistryAccess({
    registry, organizationId, inventory, clock,
    resolveActor: readCurrentActor => readCurrentActor(),
  })

  async function checkedRegistryRead(session, operation, permission) {
    function check(current) {
      const actor = current.resolveActor()
      if (!actor.permissions.includes(permission)) fail(403, 'organization-permission-required')
      if (permission === 'export') requireFresh(actor, clock())
    }
    const current = await sessions.current(session)
    check(current)
    let result
    let refreshed
    try {
      result = await operation(current.resolveActor)
    } finally {
      refreshed = await sessions.current(session)
      check(refreshed)
    }
    // The final login check can yield while inventory or registry scope changes.
    const latest = operation(refreshed.resolveActor)
    if (JSON.stringify(latest) !== JSON.stringify(result)) fail(409, 'organization-scope-changed')
    return latest
  }

  return Object.freeze({
    open: sessions.open,
    close: sessions.close,

    async self(session) {
      const startedAt = clock()
      const { resolveActor, sessionRevision } = await sessions.current(session)
      const checkedAt = clock()
      if (!validTime(startedAt) || checkedAt < startedAt) fail(409, 'directory-stale')
      // Resolve again after the clock sample so a directory change cannot leave stale authority.
      const actor = resolveActor()
      if (actor.role !== 'admin' || !actor.mfa || actor.source !== 'oidc') {
        fail(403, 'organization-self-forbidden')
      }
      requireFresh(actor, checkedAt)
      return Object.freeze({
        organizationId,
        principalId: actor.id,
        scopeRevision: sessionRevision,
        checkedAt,
        directorySyncedAt: actor.syncedAt,
        role: actor.role,
        permissions: actor.permissions,
      })
    },

    async review(session) {
      const { resolveActor, sessionRevision } = await sessions.current(session)
      const actor = resolveActor()
      if (actor.role !== 'admin' || !actor.mfa || !actor.permissions.includes('member.read')) {
        fail(403, 'organization-review-forbidden')
      }
      const checkedAt = clock()
      if (!validTime(checkedAt) || actor.syncedAt > checkedAt) fail(409, 'invalid-review-clock')
      let members
      try {
        members = directory.list()
      } catch {
        fail(409, 'invalid-directory-snapshot')
      }
      if (!Array.isArray(members)) fail(409, 'invalid-directory-snapshot')
      let directorySyncedAt = actor.syncedAt
      const rows = []
      const ids = new Set()
      for (const member of members) {
        if (member?.organizationId !== organizationId || member.enabled !== true ||
            !withinScope(actor, member)) continue
        if (rows.length === 200 || ids.has(member.id) || !validPrincipal(member, organizationId, checkedAt)) {
          fail(409, 'invalid-directory-snapshot')
        }
        ids.add(member.id)
        directorySyncedAt = Math.min(directorySyncedAt, member.syncedAt)
        rows.push(Object.freeze({
          id: member.id,
          label: member.label,
          role: member.role,
          siteCount: member.sites.length,
          groupCount: member.groups.length,
          permissions: Object.freeze(member.permissions.filter(permission => actor.permissions.includes(permission))),
        }))
      }
      return Object.freeze({
        organizationId,
        principalId: actor.id,
        scopeRevision: sessionRevision,
        checkedAt,
        directorySyncedAt,
        rows: Object.freeze(rows),
      })
    },

    list(session, query) {
      return checkedRegistryRead(session, resolveActor => access.list(resolveActor, query), 'device.read')
    },

    detail(session, id) {
      return checkedRegistryRead(session, resolveActor => access.detail(resolveActor, id), 'device.read')
    },

    reportedList(session, query) {
      return checkedRegistryRead(session, resolveActor => access.reportedList(resolveActor, query), 'device.read')
    },

    reportedDetail(session, id) {
      return checkedRegistryRead(session, resolveActor => access.reportedDetail(resolveActor, id), 'device.read')
    },

    async reportedSummary(session, query) {
      const rows = await checkedRegistryRead(
        session, resolveActor => access.reportedList(resolveActor, query), 'device.read',
      )
      return summarizeReportedPage(rows)
    },

    exportRows(session) {
      return checkedRegistryRead(session, resolveActor => access.exportRows(resolveActor), 'export')
    },
  })
}
