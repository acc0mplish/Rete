import { createActiveBindingGuard, createOrganizationGuard } from './binding-integrity.mjs'
import { fail } from './validation.mjs'

const activeEvents = new Set(['registered', 'baseline', 'moved', 'replaced', 'reactivated'])

function isUtcTimestamp(value) {
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export function createAssetLifecycle({
  db, organizationId, devices, plannedAssets, outages, findBound, inScope, firstReceipt,
}) {
  const planned = new Map(plannedAssets.map(asset => [asset.id, asset]))
  const checkOrganization = createOrganizationGuard(db, organizationId)
  const checkBinding = createActiveBindingGuard(db, organizationId)
  const findInstallation = db.prepare('SELECT active, generation, fingerprint FROM installation WHERE id = ?')
  const findAssignment = db.prepare('SELECT 1 FROM assignment WHERE id = ?')
  const findOutage = db.prepare('SELECT active FROM site_review_outage WHERE site = ?')
  const findEvent = db.prepare(`
    SELECT kind, generation, site, recorded_at
    FROM enrollment_event WHERE id = ? ORDER BY sequence DESC LIMIT 1
  `)

  function readRecord(id, allowed, includeFirstReceipt = false, match) {
    const installation = findInstallation.get(id)
    if (match && installation?.generation !== match.generation) return null
    const event = findEvent.get(id)
    const asset = planned.get(id)
    const approved = devices.get(id)
    if (asset) {
      if (installation || event || approved || findAssignment.get(id) || !allowed.has(asset.site)) return null
      return { kind: 'planned', siteId: asset.site, name: asset.name }
    }
    if (!installation || !event || !allowed.has(event.site) ||
        event.generation !== installation.generation ||
        !Number.isSafeInteger(event.generation) || event.generation < 1 ||
        !isUtcTimestamp(event.recorded_at)) return null

    if (installation.active === 0) {
      if (approved || findAssignment.get(id) || event.kind !== 'retired') return null
      checkBinding(installation)
      return { kind: 'retired', siteId: event.site, generation: event.generation, retiredAt: event.recorded_at }
    }

    const saved = findBound.get(id)
    if (!approved || !saved || !inScope(saved, allowed) || saved.site !== event.site ||
        !activeEvents.has(event.kind) ||
        (saved.received_at !== null && !isUtcTimestamp(saved.received_at))) return null
    checkBinding(saved)
    const outage = findOutage.get(saved.site)
    if (outage?.active !== 0 && outage?.active !== 1) fail(503, 'unavailable')
    return {
      kind: 'active',
      siteId: saved.site,
      name: approved.name,
      generation: saved.generation,
      lastReportAt: saved.received_at,
      suspended: saved.report_suspended === 1,
      collectionOutage: outages.has(saved.site) || outage.active === 1,
      event: event.kind,
      recordedAt: event.recorded_at,
      ...(includeFirstReceipt === true && { firstReceipt: firstReceipt.read(saved) }),
    }
  }

  return { checkOrganization, readRecord }
}
