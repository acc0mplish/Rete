import { createHash } from 'node:crypto'
import { actorHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const actions = ['request', 'confirm']
export const fieldRecoveryStates = ['none', 'pending', 'confirmed']
const isRevision = value => typeof value === 'string' && value.length === 64 && /^[0-9a-f]+$/.test(value)

function validateCommand(body) {
  if (!body || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 3 ||
      !['controlRevision', 'revision', 'action'].every(key => Object.hasOwn(body, key)) ||
      !isRevision(body.controlRevision) || !isRevision(body.revision) || !actions.includes(body.action)) {
    fail(400, 'invalid-field-recovery')
  }
}

function validTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const timestamp = Date.parse(value)
  return Number.isFinite(timestamp) && new Date(timestamp).toISOString() === value
}

function requireWrite(result) {
  if (result.changes !== 1) fail(503, 'unavailable')
}

function sameTransition(a, b) {
  return a.action === b.action && a.id === b.id && a.generation === b.generation &&
    a.actor_hash === b.actor_hash && a.recorded_at === b.recorded_at
}

export function createFieldRecoveryAuthorization(db) {
  const findAdmin = db.prepare('SELECT actor_hash FROM enrollment_exception_admin WHERE id = ?')
  return ({ admin, configured }) => {
    if (!admin) fail(403, 'forbidden')
    const actor = actorHash(configured)
    if (findAdmin.get(configured.id)?.actor_hash !== actor) fail(403, 'forbidden')
    return actor
  }
}

export function verifyFieldRecoveryHistory(saved, rows, audits, expected) {
  if (rows.length > actions.length || rows.length !== audits.length ||
      (expected && rows.length !== expected.length)) fail(503, 'unavailable')
  // Each sequence has a distinct action, so equal counts and membership imply a bijection.
  for (const [index, row] of rows.entries()) {
    if (row.sequence !== index + 1 || row.action !== actions[index] ||
        row.id !== saved.id || row.generation !== saved.generation ||
        !isRevision(row.actor_hash) || !validTimestamp(row.recorded_at) ||
        !audits.some(audit => sameTransition(row, audit)) ||
        (expected && !sameTransition(row, expected[index]))) {
      fail(503, 'unavailable')
    }
  }
  return rows
}

export function reconcileFieldRecovery(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS field_recovery_event (
      binding TEXT NOT NULL,
      report_control_revision INTEGER NOT NULL CHECK (report_control_revision > 0),
      sequence INTEGER NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation > 0),
      action TEXT NOT NULL CHECK ((sequence = 1 AND action = 'request') OR
        (sequence = 2 AND action = 'confirm')),
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (binding, report_control_revision, sequence)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS field_recovery_audit (
      action TEXT NOT NULL CHECK (action IN ('read', 'request', 'confirm')),
      actor_hash TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation > 0),
      binding TEXT NOT NULL,
      report_control_revision INTEGER NOT NULL CHECK (report_control_revision > 0),
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS field_recovery_audit_transitions
      ON field_recovery_audit (binding, report_control_revision)
      WHERE action <> 'read';
  `)
}

export function createFieldRecovery({ db, scope, transact, findBound, inScope, reportControl, authorize }) {
  const findActor = db.prepare('SELECT id FROM enrollment_exception_admin WHERE actor_hash = ?')
  const readEvents = db.prepare(`
    SELECT sequence, id, generation, action, actor_hash, recorded_at
    FROM field_recovery_event WHERE binding = ? AND report_control_revision = ?
    ORDER BY sequence LIMIT 3
  `)
  const readTransitions = db.prepare(`
    SELECT id, generation, action, actor_hash, recorded_at
    FROM field_recovery_audit
    WHERE binding = ? AND report_control_revision = ? AND action <> 'read'
    LIMIT 3
  `)
  const insertEvent = db.prepare(`
    INSERT INTO field_recovery_event
      (binding, report_control_revision, sequence, id, generation, action, actor_hash, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const insertAudit = db.prepare(`
    INSERT INTO field_recovery_audit
      (action, actor_hash, id, generation, binding, report_control_revision, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const readAudit = db.prepare(`
    SELECT action, actor_hash, id, generation, binding, report_control_revision, recorded_at
    FROM field_recovery_audit WHERE rowid = ?
  `)
  const changes = db.prepare('SELECT total_changes() AS count')

  return (member, id, body) => transact(() => {
    const access = scope(member)
    const actor = authorize(access)
    const { allowed, revision: scopeRevision } = access
    const saved = isDeviceId(id) && findBound.get(id)
    if (!saved || !inScope(saved, allowed)) fail(404, 'not-found')
    if (body !== undefined) validateCommand(body)

    const { suspended, revision: controlRevision } = reportControl.read(saved)
    if (!suspended || (body !== undefined && body.controlRevision !== controlRevision)) {
      fail(409, 'stale-field-recovery')
    }
    // The numeric round persists across restarts. The API control revision is startup-bound.
    const { binding, generation, report_control_revision: round } = saved
    if (!Number.isSafeInteger(round) || round < 1) fail(503, 'unavailable')
    const revisionFor = count => createHash('sha256').update(JSON.stringify([
      'field-recovery', controlRevision, count,
    ])).digest('hex')
    function verifiedHistory(expected) {
      return verifyFieldRecoveryHistory(saved, readEvents.all(binding, round),
        readTransitions.all(binding, round), expected)
    }

    const expected = verifiedHistory()
    const now = new Date().toISOString()
    const action = body === undefined ? 'read' : body.action
    const transition = { action, id, generation, actor_hash: actor, recorded_at: now }
    // Count trigger writes too. Only the audit and optional event may change.
    const before = changes.get().count
    if (body !== undefined) {
      if (body.revision !== revisionFor(expected.length) || action !== actions[expected.length]) {
        fail(409, 'stale-field-recovery')
      }
      requireWrite(insertEvent.run(binding, round, expected.length + 1, id, generation, action, actor, now))
      expected.push(transition)
    }
    const inserted = insertAudit.run(action, actor, id, generation, binding, round, now)
    requireWrite(inserted)
    const audit = readAudit.get(inserted.lastInsertRowid)
    if (!audit || audit.binding !== binding || audit.report_control_revision !== round ||
        !sameTransition(audit, transition) || changes.get().count - before !== (action === 'read' ? 1 : 2)) {
      fail(503, 'unavailable')
    }
    const events = verifiedHistory(expected).map(row => ({
      action: row.action,
      actorId: findActor.get(row.actor_hash)?.id ?? null,
      recordedAt: row.recorded_at,
    }))
    return {
      scopeRevision, id, generation, controlRevision, revision: revisionFor(events.length),
      state: fieldRecoveryStates[events.length], events,
    }
  })
}
