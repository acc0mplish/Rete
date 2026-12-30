import { DatabaseSync } from 'node:sqlite'
import { isDeviceId } from '../../../registry/validation.mjs'
import { catalogBinding, encodeOverlays, readAuthority, requireState, restoreOverlay } from './codec.mjs'
import { auditLimit, checkSchema, readState } from './schema.mjs'

function guarded(operation) {
  try {
    return operation()
  } catch {
    throw new Error('team-persistence-unavailable')
  }
}

function transaction(db, begin, operation) {
  requireState(db.isTransaction === false)
  db.exec(begin)
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

// Use the latest load from this instance as the authority for commit. A dirty
// load must be committed with its pruned overlays to make cleanup durable.
export function openTeamPersistence(db, organizationId, options = {}) {
  return guarded(() => {
    const { catalogGeneration: generation = 1 } = options
    requireState(Number.isSafeInteger(generation) && generation > 0)
    requireState(db instanceof DatabaseSync && isDeviceId(organizationId))
    transaction(db, 'BEGIN IMMEDIATE', () => {
      checkSchema(db, organizationId, true)
      requireState(readState(db, organizationId).generation <= generation)
    })
    let loaded
    return Object.freeze({
      organizationId,
      load(members, catalog) {
        loaded = undefined
        return guarded(() => {
          const { accounts, catalogDigest } = readAuthority(organizationId, members, catalog)
          const binding = catalogBinding(organizationId, generation, catalogDigest)
          const snapshot = transaction(db, 'BEGIN IMMEDIATE', () => {
            checkSchema(db, organizationId)
            const state = readState(db, organizationId)
            requireState(state.generation < generation ||
              (state.generation === generation && state.catalogDigest === catalogDigest))
            if (state.generation !== 0) return state
            // Bind an empty database without consuming its first command revision.
            const initial = db.prepare(`
              UPDATE main.team_roster_state SET catalog_generation = ?, catalog_digest = ?, catalog_binding = ?
              WHERE singleton = 1 AND organization_id = ? AND revision = 0 AND catalog_generation = 0
            `).run(generation, catalogDigest, binding, organizationId)
            requireState(initial.changes === 1)
            const bound = readState(db, organizationId)
            requireState(bound.revision === 0 && bound.generation === generation && bound.catalogDigest === catalogDigest)
            return bound
          })
          const overlays = new Map()
          let dirty = snapshot.generation < generation
          for (const [id, saved] of snapshot.overlays) {
            const restored = restoreOverlay(saved, accounts.get(id))
            if (restored.overlay) overlays.set(id, restored.overlay)
            dirty ||= restored.dirty
          }
          loaded = { revision: snapshot.revision, accounts, catalogDigest, binding,
            priorGeneration: snapshot.generation, priorDigest: snapshot.catalogDigest }
          return { revision: snapshot.revision, overlays, dirty }
        })
      },
      commit(revision, overlays, event = null) {
        return guarded(() => {
          requireState(loaded && revision === loaded.revision && revision < Number.MAX_SAFE_INTEGER)
          const rows = encodeOverlays(overlays, loaded.accounts)
          let action = null
          if (event !== null) {
            requireState(event && typeof event === 'object' && !Array.isArray(event))
            action = event.action
            requireState((action === 'assign' || action === 'edit') && event.status === 200)
          }
          const next = revision + 1
          transaction(db, 'BEGIN IMMEDIATE', () => {
            checkSchema(db, organizationId)
            const current = readState(db, organizationId)
            const { priorGeneration, priorDigest, catalogDigest, binding } = loaded
            requireState(current.revision === revision && current.generation === priorGeneration &&
              current.catalogDigest === priorDigest)
            const expected = current.events
            if (action !== null) expected.push({ revision: next, action, status: 200 })
            const evicted = expected.length > auditLimit ? expected.shift() : null
            const updated = db.prepare(`
              UPDATE main.team_roster_state SET revision = ?, overlay_count = ?, audit_count = ?,
                catalog_generation = ?, catalog_digest = ?, catalog_binding = ?
              WHERE singleton = 1 AND organization_id = ? AND revision = ?
                AND catalog_generation = ? AND catalog_digest = ?
            `).run(next, rows.length, expected.length, generation, catalogDigest, binding,
              organizationId, revision, priorGeneration, priorDigest)
            requireState(updated.changes === 1)
            const deleted = db.prepare('DELETE FROM main.team_roster_overlays').run()
            requireState(deleted.changes === current.overlays.size)
            const insert = db.prepare('INSERT INTO main.team_roster_overlays VALUES (?, ?)')
            for (const row of rows) requireState(insert.run(...row).changes === 1)
            if (evicted) {
              const remove = db.prepare('DELETE FROM main.team_roster_audit WHERE revision = ?')
              requireState(remove.run(evicted.revision).changes === 1)
            }
            if (action !== null) {
              const append = db.prepare('INSERT INTO main.team_roster_audit VALUES (?, ?, 200)')
              requireState(append.run(next, action).changes === 1)
            }
            const result = readState(db, organizationId)
            const payloads = new Map(rows)
            requireState(result.revision === next && result.generation === generation &&
              result.catalogDigest === catalogDigest && result.rows.length === rows.length &&
              result.rows.every(row => payloads.get(row.account_id)?.equals(row.payload)) &&
              result.events.length === expected.length && result.events.every((event, index) =>
                event.revision === expected[index].revision && event.action === expected[index].action &&
                event.status === expected[index].status))
          })
          loaded = undefined
          return next
        })
      },
    })
  })
}
