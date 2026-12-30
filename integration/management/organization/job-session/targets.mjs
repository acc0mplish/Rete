import { fail, isDeviceId, isSiteId } from '../../registry/validation.mjs'

function denied() {
  fail(403, 'organization_job_target_denied')
}

export function readTarget({ inventory, registry, organizationId }, actor, deviceId) {
  const rows = inventory()
  if (!Array.isArray(rows)) denied()
  const ids = new Set()
  const groupSites = new Map()
  let target
  for (const row of rows) {
    const { id, generation, siteId, groupId } = row
    if (!isDeviceId(id) || !isSiteId(siteId) || !isDeviceId(groupId) ||
        !Number.isSafeInteger(generation) || generation < 1 || ids.has(id) ||
        (groupSites.has(groupId) && groupSites.get(groupId) !== siteId) ||
        (row.organizationId !== undefined && row.organizationId !== organizationId)) denied()
    ids.add(id)
    groupSites.set(groupId, siteId)
    if (id === deviceId) target = { id, organizationId, siteId, groupId, generation }
  }
  if (!target || !actor.sites.includes(target.siteId) || !actor.groups.includes(target.groupId)) denied()
  const { id, siteId, groupId, generation } = target
  const detail = registry.detail(actor, id)
  const device = detail?.device
  const revision = detail?.scopeRevision
  if (device?.id !== id || device.site?.id !== siteId || device.group?.siteId !== siteId ||
      device.group.id !== groupId || device.enrollment?.generation !== generation ||
      device.reportControl?.id !== id || device.reportControl.generation !== generation ||
      typeof revision !== 'string' || !revision.trim() || revision.trim() === '*') denied()
  return { target, revision }
}
