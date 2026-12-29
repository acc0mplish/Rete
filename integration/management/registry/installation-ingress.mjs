import { restoreLifecycleHistory } from './installation-retirement.mjs'
import { positiveInteger } from './installation-transitions.mjs'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

export function prepareInstallationEnrollment(db) {
  return db.prepare(`
    SELECT a.binding, e.sequence, e.kind,
      EXISTS (SELECT 1 FROM enrollment_event AS prior
        WHERE prior.id = i.id AND prior.generation < i.generation AND prior.sequence < e.sequence
      ) AS reenrolled
    FROM installation AS i
    JOIN used_certificate AS u ON u.fingerprint = i.fingerprint
    JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    JOIN retired_assignment AS witness ON witness.id = a.id AND witness.generation = a.generation
      AND witness.binding = a.binding AND witness.site = a.site
    JOIN enrollment_event AS e ON e.sequence = (
      SELECT sequence FROM enrollment_event WHERE id = i.id ORDER BY sequence DESC LIMIT 1
    )
    WHERE i.active = 1 AND i.id = ? AND i.generation = ? AND a.site = ?
      AND e.generation = i.generation AND e.site = a.site
      AND e.kind IN ('registered', 'baseline', 'moved', 'replaced', 'reactivated')
  `)
}

export function createInstallationIngressGuard(db, organizationId) {
  const journalSchema = db.prepare(`
    SELECT name, type FROM main.sqlite_schema
    WHERE name COLLATE NOCASE IN ('installation_lifecycle_event', 'installation_lifecycle_legacy')
  `)
  const lookup = prepareInstallationEnrollment(db)

  // The caller owns the report transaction. The journal can be initialized
  // by another connection after this registry opens.
  return function requireInstalled(saved) {
    const forbidden = () => fail(403, 'forbidden')
    let latest
    try {
      const schema = journalSchema.all()
      if (schema.length === 0) return
      if (schema.length !== 1 || schema[0].name !== 'installation_lifecycle_event' ||
          schema[0].type !== 'table') forbidden()

      // The binding and latest enrollment sequence also catch damaged stream
      // keys. A prior generation on its own does not belong to this stream.
      const events = db.prepare(`
        SELECT organization_id, id, generation, binding, enrollment_sequence, revision,
          operation_id, action, state, proof_kind, proof_reference
        FROM main.installation_lifecycle_event
        WHERE (id = ? AND generation = ?) OR binding = ? OR enrollment_sequence = (
          SELECT sequence FROM enrollment_event WHERE id = ? ORDER BY sequence DESC LIMIT 1
        )
        ORDER BY revision
      `)
      const args = [saved.id, saved.generation, saved.binding, saved.id]
      if (!events.get(...args)) return
      const enrollment = lookup.get(saved.id, saved.generation, saved.site)
      if (!enrollment || enrollment.binding !== saved.binding || !isOperationId(enrollment.binding) ||
          !positiveInteger(enrollment.sequence)) forbidden()
      const key = [organizationId, saved.id, saved.generation]
      latest = restoreLifecycleHistory(events.iterate(...args), key, enrollment, 1)[0]
    } catch {
      forbidden()
    }
    if (latest?.state !== 'installed') forbidden()
  }
}
