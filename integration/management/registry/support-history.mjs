import { createHash } from 'node:crypto'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'
import { advanceSupport, projectSupport } from './support-lifecycle.mjs'

export function supportReviewRevision(site, { identity, role, revision }) {
  return createHash('sha256').update(JSON.stringify([site, identity, role, revision])).digest('hex')
}

function checkedEvents(row, receipts) {
  const unavailable = () => fail(503, 'unavailable')
  if (receipts.length !== row.revision || receipts[0]?.action !== 'open') unavailable()
  let state = { revision: 1, owner: null, controller_ack: 0, host_ack: 0, revoked: 0, host_stop: 0 }
  for (const [index, receipt] of receipts.entries()) {
    if (receipt.revision !== index + 1 || receipt.prior_owner_hash !== state.owner ||
        !/^[a-f0-9]{64}$/.test(receipt.actor_hash) || !/^[a-f0-9]{64}$/.test(receipt.authority_revision_hash) ||
        !Number.isFinite(Date.parse(receipt.at)) || new Date(receipt.at).toISOString() !== receipt.at) unavailable()
    if (index > 0) {
      try {
        state = advanceSupport(state, receipt.action, receipt.actor_hash)
      } catch {
        unavailable()
      }
    }
  }
  if (Object.keys(state).some(key => state[key] !== row[key])) unavailable()
  return receipts.map(({ action, at }) => ({ action, at }))
}

export function prepareSupportHistory(db) {
  // The current assignment witness is replaced on re-enrollment. Pin the
  // original enrollment event while the binding is authoritative.
  const upgrading = !db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'support_origin'").get()
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_origin (
      binding TEXT PRIMARY KEY, enrollment_sequence INTEGER NOT NULL, fingerprint TEXT NOT NULL
    ) STRICT;
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_legacy_retirement (
      binding TEXT PRIMARY KEY, enrollment_sequence INTEGER NOT NULL, retirement_sequence INTEGER NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS support_legacy_quarantine (
      binding TEXT PRIMARY KEY, reason TEXT NOT NULL
    ) STRICT;
  `)
  // Enrollment events alone do not identify a binding. Require both
  // retirement records and the immediately preceding enrollment for that ID.
  const proof = `
    SELECT b.binding, e.sequence AS enrollment_sequence, r.sequence AS retirement_sequence,
      e.id, e.site, e.generation, r.recorded_at
    FROM retired_recovery_binding b
    JOIN retired_recovery_witness w USING (sequence, id, generation, site, binding, retired_at)
    JOIN enrollment_event r USING (sequence, id, generation, site)
    JOIN enrollment_event e ON e.sequence = (
      SELECT MAX(sequence) FROM enrollment_event WHERE id = r.id AND sequence < r.sequence
    )
    WHERE r.kind = 'retired' AND r.recorded_at = b.retired_at
      AND w.suspended IS b.suspended AND w.control_revision IS b.control_revision
      AND e.id = r.id AND e.generation = r.generation AND e.site = r.site
      AND e.kind IN ('registered','baseline','moved','replaced','reactivated')
  `
  const events = db.prepare(`
    SELECT revision, action, actor_hash, prior_owner_hash, authority_revision_hash, recorded_at AS at
    FROM support_receipt WHERE binding = ? ORDER BY revision
  `)
  const record = db.prepare(`
    INSERT INTO support_origin (binding, enrollment_sequence, fingerprint)
    SELECT a.binding, e.sequence, i.fingerprint FROM assignment a
    JOIN installation i USING (id, generation)
    JOIN retired_assignment w USING (id, generation, site, binding)
    JOIN enrollment_event e USING (id, generation, site)
    WHERE a.binding = ? AND i.active = 1 AND e.kind <> 'retired'
      AND e.sequence = (SELECT MAX(sequence) FROM enrollment_event WHERE id = a.id)
  `)
  if (upgrading) {
    const archived = db.prepare(`SELECT * FROM (${proof}) WHERE binding = ?`)
    const pin = db.prepare('INSERT INTO support_legacy_retirement VALUES (?, ?, ?)')
    const quarantine = db.prepare('INSERT INTO support_legacy_quarantine VALUES (?, ?)')
    const active = db.prepare('SELECT id, generation, site FROM assignment WHERE binding = ?')
    for (const row of db.prepare('SELECT * FROM support_queue').all()) {
      const { binding } = row
      const assignment = active.get(binding)
      if (assignment) {
        if (assignment.id === row.device_id && assignment.generation === row.generation &&
            assignment.site === row.site && events.get(binding)?.action === 'open') record.run(binding)
        continue
      }
      const matches = archived.all(binding)
      const origin = matches[0]
      if (matches.length !== 1 || !isOperationId(binding) || origin.id !== row.device_id ||
          origin.site !== row.site || origin.generation !== row.generation ||
          !Number.isFinite(Date.parse(origin.recorded_at)) ||
          new Date(origin.recorded_at).toISOString() !== origin.recorded_at) {
        quarantine.run(binding, 'unverified-retirement')
        continue
      }
      checkedEvents(row, events.all(binding))
      if (pin.run(binding, origin.enrollment_sequence, origin.retirement_sequence).changes !== 1) {
        fail(503, 'unavailable')
      }
    }
  }
  const mismatch = db.prepare(`
    SELECT 1 FROM support_queue q
    LEFT JOIN support_origin o ON o.binding = q.binding
    LEFT JOIN support_legacy_quarantine k ON k.binding = q.binding
    LEFT JOIN support_legacy_retirement l ON l.binding = q.binding
    LEFT JOIN (${proof}) p ON p.binding = l.binding AND p.enrollment_sequence = l.enrollment_sequence
      AND p.retirement_sequence = l.retirement_sequence
    LEFT JOIN enrollment_event e ON e.sequence = COALESCE(o.enrollment_sequence, l.enrollment_sequence)
    LEFT JOIN assignment a ON a.binding = q.binding
    LEFT JOIN installation i ON i.id = e.id
    LEFT JOIN retired_assignment w ON w.id = e.id
    WHERE (q.site = ? OR e.site = ? OR a.site = ?)
      AND (k.binding IS NULL OR a.binding IS NOT NULL OR o.binding IS NOT NULL OR l.binding IS NOT NULL) AND (
      k.binding IS NOT NULL OR
      e.id IS NOT q.device_id OR e.generation IS NOT q.generation OR e.site IS NOT q.site
      OR e.kind NOT IN ('registered','baseline','moved','replaced','reactivated')
      OR CASE WHEN l.binding IS NOT NULL THEN
        p.binding IS NULL OR o.binding IS NOT NULL OR a.binding IS NOT NULL
      ELSE
        NOT EXISTS (SELECT 1 FROM used_certificate WHERE fingerprint = o.fingerprint)
        OR (i.generation = e.generation AND i.fingerprint <> o.fingerprint)
      END
      OR CASE WHEN a.binding IS NULL THEN
        NOT EXISTS (SELECT 1 FROM enrollment_event later WHERE later.id = e.id AND later.sequence > e.sequence)
      ELSE
        a.id <> e.id OR a.generation <> e.generation OR a.site <> e.site
        OR i.active IS NOT 1 OR i.generation IS NOT e.generation
        OR w.binding IS NOT a.binding OR w.generation IS NOT a.generation OR w.site IS NOT a.site
        OR EXISTS (SELECT 1 FROM enrollment_event later WHERE later.id = e.id AND later.sequence > e.sequence)
      END
    ) LIMIT 1
  `)
  const retired = db.prepare(`
    SELECT q.* FROM support_queue AS q
    WHERE q.site = ? AND NOT EXISTS (SELECT 1 FROM support_legacy_quarantine WHERE binding = q.binding)
      AND NOT EXISTS (
      SELECT 1 FROM assignment AS a JOIN installation AS i USING (id, generation)
      WHERE a.binding = q.binding AND i.active = 1
    )
    ORDER BY q.device_id, q.generation, q.binding
  `)
  return {
    retired,
    // A quarantined binding cannot be disclosed or addressed by the new site.
    // Replay even apparently idle rows. Only an untouched open or a verified
    // host stop proves that no previous owner still needs cleanup.
    released(row) {
      const chain = checkedEvents(row, events.all(row.binding))
      return chain.length === 1 || chain.at(-1).action === 'host-stop'
    },
    record(binding) {
      if (record.run(binding).changes !== 1) fail(503, 'unavailable')
    },
    verify(site) {
      if (mismatch.get(site, site, site)) fail(503, 'unavailable')
    },
    project(row, { actor, role }, historical) {
      const item = projectSupport(row, actor)
      const actions = []
      if (role === 'dispatcher' && item.assigned) actions.push('revoke', 'offboard')
      if (role === 'operator' && !historical) {
        if (!item.assigned && (!item.priorRevoked || item.hostConfirmedStop)) actions.push('claim')
        if (item.assignedToYou && !item.controllerAcknowledged) actions.push('controller-ack')
      }
      return { ...item, historical, actions, events: checkedEvents(row, events.all(row.binding)) }
    },
  }
}
