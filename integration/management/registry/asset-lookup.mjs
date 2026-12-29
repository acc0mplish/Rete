import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'
import { assetReconciliation, createAssetReconciliation } from './asset-reconciliation.mjs'
import { createAssetLifecycle } from './lifecycle.mjs'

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
  const { checkOrganization, readRecord } = createAssetLifecycle({
    db, organizationId, devices, plannedAssets, outages, findBound, inScope, firstReceipt,
  })
  const audit = db.prepare(`
    INSERT INTO asset_lookup_audit (organization_id, actor_hash, recorded_at, returned_count)
    VALUES (?, ?, ?, ?)
  `)
  const readAudit = db.prepare('SELECT * FROM asset_lookup_audit WHERE rowid = ?')
  const totalChanges = db.prepare('SELECT total_changes() AS count')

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

  function adminScope(member) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    return access
  }

  const assetLookup = (member, params) => transactLookup(() => {
    const { allowed, configured, revision } = adminScope(member)
    const id = params.get('device')
    if (params.size !== 1 || !isDeviceId(id)) fail(400, 'invalid-query')

    checkOrganization()
    const asOf = new Date().toISOString()
    const record = readRecord(id, allowed)
    saveAudits([{ record }], configured, asOf)
    return { scopeRevision: revision, asOf, id, record }
  })

  const assetBatch = (member, params, includeFirstReceipt = false) => transactLookup(() => {
    const { allowed, configured, revision } = adminScope(member)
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

  return {
    assetLookup,
    assetBatch,
    [assetReconciliation]: createAssetReconciliation({
      organizationId, adminScope, transactLookup, checkOrganization, readRecord,
    }),
  }
}
