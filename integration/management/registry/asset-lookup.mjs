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
  db, organizationId, scope, transact, devices, plannedAssets, outages, findBound, inScope,
}) {
  const planned = new Map(plannedAssets.map(asset => [asset.id, asset]))
  const findInstallation = db.prepare('SELECT active, generation FROM installation WHERE id = ?')
  const findAssignment = db.prepare('SELECT 1 FROM assignment WHERE id = ?')
  const findEvent = db.prepare(`
    SELECT kind, generation, site, recorded_at
    FROM enrollment_event WHERE id = ? ORDER BY sequence DESC LIMIT 1
  `)
  const audit = db.prepare(`
    INSERT INTO asset_lookup_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)

  function readRecord(id, allowed) {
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
      return { kind: 'retired', siteId: event.site, generation: event.generation, retiredAt: event.recorded_at }
    }

    const saved = findBound.get(id)
    if (!approved || !saved || !inScope(saved, allowed) || saved.site !== event.site ||
        !activeEvents.has(event.kind) ||
        (saved.received_at !== null && !isUtcTimestamp(saved.received_at))) return null
    return {
      kind: 'active',
      siteId: saved.site,
      name: approved.name,
      generation: saved.generation,
      lastReportAt: saved.received_at,
      suspended: saved.report_suspended === 1,
      collectionOutage: outages.has(saved.site),
      event: event.kind,
      recordedAt: event.recorded_at,
    }
  }

  return (member, params) => transact(() => {
    const { admin, allowed, configured, revision } = scope(member)
    if (!admin) fail(403, 'forbidden')
    const id = params.get('device')
    if (params.size !== 1 || !isDeviceId(id)) fail(400, 'invalid-query')

    const asOf = new Date().toISOString()
    const record = readRecord(id, allowed)
    const { changes } = audit.run(organizationId, actorHash(configured), asOf, record === null ? 0 : 1)
    if (changes !== 1) throw new Error('asset lookup audit insertion failed')
    return { scopeRevision: revision, asOf, id, record }
  })
}
