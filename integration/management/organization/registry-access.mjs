import { fail, isDeviceId, isSiteId } from '../registry/validation.mjs'
import { can, validActor } from './access.mjs'
import { registryReport } from './scoped-devices/report.mjs'

function trusted(read) {
  try {
    return read()
  } catch {
    fail(503, 'unavailable')
  }
}

function readInventory(inventory) {
  return trusted(() => {
    const targets = new Map()
    const groupSites = new Map()
    const rows = inventory()
    if (!Array.isArray(rows)) throw new Error()
    for (const { id, generation, siteId, groupId } of rows) {
      if (!isDeviceId(id) || !isSiteId(siteId) || !isDeviceId(groupId) ||
          !Number.isSafeInteger(generation) ||
          generation < 1 || targets.has(id) || (groupSites.has(groupId) && groupSites.get(groupId) !== siteId)) {
        throw new Error()
      }
      targets.set(id, { id, generation, siteId, groupId })
      groupSites.set(groupId, siteId)
    }
    return targets
  })
}

function sameTarget(previous, current) {
  return current && previous.id === current.id && previous.generation === current.generation &&
    previous.siteId === current.siteId && previous.groupId === current.groupId
}

function actorKey(actor) {
  return JSON.stringify([
    actor.organizationId, actor.id, actor.issuer, actor.subject, actor.role, actor.source,
    actor.revision, actor.sessionRevision, actor.syncedAt, actor.mfa,
    [...actor.permissions].sort(), [...actor.sites].sort(), [...actor.groups].sort(),
  ])
}

export function createRegistryAccess({ registry, organizationId, resolveActor, inventory, clock }) {
  if (!isDeviceId(organizationId) || typeof registry?.detail !== 'function' ||
      [resolveActor, inventory, clock].some(callback => typeof callback !== 'function')) fail(400, 'invalid-config')

  function context(ref, action) {
    const candidate = trusted(() => resolveActor(ref))
    const now = trusted(clock)
    if (candidate == null) fail(401, 'unauthenticated')
    if (!validActor(candidate, now) || candidate.organizationId !== organizationId ||
        !candidate.permissions.includes(action)) fail(403, 'forbidden')
    const actor = {
      ...candidate,
      permissions: [...candidate.permissions], sites: [...candidate.sites], groups: [...candidate.groups],
    }
    return { actor, now, key: actorKey(actor) }
  }

  function read({ actor, now }, target, includeReport) {
    // Never depend on the legacy configured role to elevate the directory actor.
    if (actor.role !== 'admin') return null
    const { id, generation, siteId, groupId } = target
    let detail
    try {
      detail = registry.detail(actor, id)
    } catch (error) {
      if ([401, 403, 404].includes(error?.status)) return null
      fail(503, 'unavailable')
    }
    const device = detail?.device
    // The legacy registry only publishes generation to its configured admins.
    if (device?.id !== id || device.site?.id !== siteId || device.group?.siteId !== siteId ||
        device.group.id !== groupId || device.enrollment?.generation !== generation ||
        device.reportControl?.id !== id || device.reportControl.generation !== generation ||
        typeof device.editVersion !== 'string' || typeof detail.scopeRevision !== 'string' ||
        typeof device.name !== 'string') return null
    const row = { id, name: device.name, siteId, groupId }
    if (includeReport) row.report = registryReport(device, now)
    return {
      revision: detail.scopeRevision,
      editVersion: device.editVersion,
      controlRevision: includeReport ? device.reportControl.revision : undefined,
      row,
    }
  }

  function collect(ref, action, id, includeReport = false) {
    const initial = context(ref, action)
    const allowed = ({ actor, now }, target) => {
      const scope = { organizationId, siteId: target.siteId, groupId: target.groupId }
      return can(actor, { ...scope, action }, now) &&
        (action !== 'export' || can(actor, { ...scope, action: 'device.read' }, now))
    }
    const targets = readInventory(inventory)
    const candidates = id === undefined ? targets.values() : [targets.get(id)]
    const reads = []
    for (const target of candidates) {
      if (!target || !allowed(initial, target)) continue
      const found = read(initial, target, includeReport)
      if (found) reads.push({ target, found })
    }
    const refreshedTargets = readInventory(inventory)
    const refreshed = context(ref, action)
    if (initial.key !== refreshed.key) fail(403, 'forbidden')
    const results = []
    for (const { target, found } of reads) {
      if (!sameTarget(target, refreshedTargets.get(target.id)) || !allowed(refreshed, target)) continue
      const current = read(refreshed, target, includeReport)
      if (current && current.revision === found.revision && current.editVersion === found.editVersion) {
        if (includeReport && (current.controlRevision !== found.controlRevision ||
            JSON.stringify(current.row.report) !== JSON.stringify(found.row.report))) {
          fail(409, 'organization-scope-changed')
        }
        results.push({ target, row: current.row })
      }
    }
    const finalTargets = readInventory(inventory)
    const final = context(ref, action)
    if (initial.key !== final.key) fail(403, 'forbidden')
    return results.filter(({ target }) => sameTarget(target, finalTargets.get(target.id)) &&
      allowed(final, target)).map(({ row }) => Object.freeze(row))
  }

  function list(ref, query = '', includeReport = false) {
    if (typeof query !== 'string' || query.length > 200) fail(400, 'invalid-query')
    const term = query.trim().toLowerCase()
    return Object.freeze(collect(ref, 'device.read', undefined, includeReport).filter(({ id, name }) =>
      id.toLowerCase().includes(term) || name.toLowerCase().includes(term)))
  }

  function detail(ref, id, includeReport = false) {
    if (!isDeviceId(id)) fail(404, 'not-found')
    const [row] = collect(ref, 'device.read', id, includeReport)
    if (!row) fail(404, 'not-found')
    return row
  }

  return Object.freeze({
    list: (ref, query) => list(ref, query),
    detail: (ref, id) => detail(ref, id),
    reportedList: (ref, query) => list(ref, query, true),
    reportedDetail: (ref, id) => detail(ref, id, true),
    exportRows(ref) {
      return Object.freeze(collect(ref, 'export'))
    },
  })
}
