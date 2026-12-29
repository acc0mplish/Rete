import { createActiveBindingGuard, createOrganizationGuard } from './binding-integrity.mjs'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const activeEvents = new Set(['registered', 'baseline', 'moved', 'replaced', 'reactivated'])

function isUtcTimestamp(value) {
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export function reconcileAssetLookup(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS asset_lookup_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      returned_count INTEGER NOT NULL CHECK (returned_count IN (0, 1))
    ) STRICT;
  `)
}

export function createAssetLookup({
  db, organizationId, scope, transact, devices, plannedAssets, outages, findBound, inScope, firstReceipt,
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
  const audit = db.prepare(`
    INSERT INTO asset_lookup_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)
  const readAudit = db.prepare('SELECT * FROM asset_lookup_audit WHERE rowid = ?')
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  function readRecord(id, allowed, includeFirstReceipt = false) {
    const installation = findInstallation.get(id)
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

  function saveAudits(items, configured, asOf) {
    const actor = actorHash(configured)
    const before = totalChanges.get().count
    const expectedAudits = items.map(({ record }) => {
      const count = record === null ? 0 : 1
      const inserted = audit.run(organizationId, actor, asOf, count)
      if (inserted.changes !== 1) fail(503, 'unavailable')
      return { rowid: inserted.lastInsertRowid, count }
    })

    // Count trigger writes and verify the saved rows after all inserts.
    if (totalChanges.get().count - before !== items.length) fail(503, 'unavailable')
    for (const { rowid, count } of expectedAudits) {
      const saved = readAudit.get(rowid)
      if (!saved || saved.organization_id !== organizationId || saved.actor_hash !== actor ||
          saved.recorded_at !== asOf || saved.returned_count !== count) fail(503, 'unavailable')
    }
  }

  function transactLookup(operation) {
    try {
      return transact(operation)
    } catch (error) {
      if (error.status) throw error
      fail(503, 'unavailable')
    }
  }

  const assetLookup = (member, params) => transactLookup(() => {
    const { admin, allowed, configured, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    const id = params.get('device')
    if (params.size !== 1 || !isDeviceId(id)) fail(400, 'invalid-query')

    checkOrganization()
    const asOf = new Date().toISOString()
    const record = readRecord(id, allowed)
    saveAudits([{ record }], configured, asOf)
    return { scopeRevision: revision, asOf, id, record }
  })

  const assetBatch = (member, params, includeFirstReceipt = false) => transactLookup(() => {
    const { admin, allowed, configured, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    if (params.size < 1 || params.size > 20) fail(400, 'invalid-query')
    const ids = params.getAll('device')
    if (ids.length !== params.size || new Set(ids).size !== ids.length ||
        !ids.every(isDeviceId)) fail(400, 'invalid-query')

    checkOrganization()
    const asOf = new Date().toISOString()
    const items = ids.map(id => ({ id, record: readRecord(id, allowed, includeFirstReceipt) }))
    saveAudits(items, configured, asOf)
    return { scopeRevision: revision, asOf, items }
  })

  return { assetLookup, assetBatch }
}
