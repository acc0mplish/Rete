import { unavailable } from './enrollment-hold-audit.mjs'

// Main-schema triggers must compile on legacy connections without application functions.
// BEGIN IMMEDIATE keeps the permit private to the writer until it is deleted or rolled back.
const permit = 'enrollment_hold_approval'
const schema = new Map([[permit, `CREATE TABLE ${permit} (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  phase INTEGER NOT NULL CHECK (phase BETWEEN 0 AND 2),
  sequence INTEGER NOT NULL,
  authority TEXT NOT NULL,
  organization_id TEXT NOT NULL,
  id TEXT NOT NULL,
  binding TEXT NOT NULL,
  site_id TEXT NOT NULL,
  spki_sha256 TEXT NOT NULL,
  actor TEXT NOT NULL,
  recorded_at TEXT NOT NULL
) STRICT`]])

const approved = 'NEW.approved_by IS NOT NULL OR NEW.approved_at IS NOT NULL'
const approving = "NEW.action = 'approve'"
const match = `FROM ${permit} AS p JOIN enrollment_hold_state AS s
    ON s.singleton = 1 AND s.paused = 0 AND s.sequence = p.sequence
      AND s.authority = p.authority AND s.organization_id = p.organization_id
    WHERE p.id = NEW.id AND p.site_id = NEW.site_id AND p.spki_sha256 = NEW.spki_sha256`

function guard(table, operation, condition, authorized = '0', consume = '') {
  const name = `${permit}_${table}_${operation.toLowerCase()}`
  schema.set(name, `CREATE TRIGGER ${name} BEFORE ${operation} ON ${table}
    WHEN (${condition}) AND NOT EXISTS (
      SELECT 1 FROM enrollment_hold_state WHERE singleton = 1 AND sequence = 0 AND paused = 0
    )
    BEGIN
      SELECT CASE WHEN NOT (${authorized}) THEN RAISE(ABORT, 'enrollment-paused') END;
      ${consume}
    END`)
}

guard('enrollment_review', 'INSERT', approved)
guard('enrollment_review', 'UPDATE', approved, `EXISTS (
    SELECT 1 ${match} AND p.phase = 0 AND p.binding = NEW.binding
      AND p.actor = NEW.approved_by AND p.recorded_at = NEW.approved_at
      AND OLD.approved_by IS NULL AND OLD.approved_at IS NULL
      AND OLD.id = NEW.id AND OLD.binding = NEW.binding AND OLD.site_id = NEW.site_id
      AND OLD.spki_sha256 = NEW.spki_sha256 AND OLD.name = NEW.name
  )`, `UPDATE ${permit} SET phase = 1 WHERE singleton = 1;`)
guard('enrollment_review_audit', 'UPDATE', approving)
guard('enrollment_review_audit', 'INSERT', approving, `EXISTS (
    SELECT 1 ${match} AND p.phase = 2 AND p.organization_id = NEW.organization_id
      AND p.actor = NEW.actor AND p.recorded_at = NEW.recorded_at
      AND EXISTS (SELECT 1 FROM enrollment_review AS r WHERE r.id = p.id
        AND r.binding = p.binding AND r.site_id = p.site_id AND r.spki_sha256 = p.spki_sha256
        AND r.approved_by = p.actor AND r.approved_at = p.recorded_at)
  )`)

export function checkApprovalSchema(db, install = false) {
  const entries = db.prepare(`
    SELECT name, sql FROM main.sqlite_schema WHERE lower(name) GLOB 'enrollment_hold_approval*'
  `).all()
  // Upgrade intact v1 registries atomically. Never repair a partial installation.
  if (install && entries.length === 0 && db.isTransaction) {
    for (const sql of schema.values()) db.exec(sql)
    return checkApprovalSchema(db)
  }
  const saved = new Map(entries.map(row => [row.name, row.sql]))
  if (entries.length !== schema.size || [...schema].some(([name, sql]) => saved.get(name) !== sql) ||
      db.prepare(`SELECT 1 FROM main.${permit} LIMIT 1`).get()) unavailable()
}

export function writeApproval(db, state, organizationId, candidate, update, audit) {
  if (!db.isTransaction || state.paused) unavailable()
  if (state.sequence === 0) {
    update()
    return audit()
  }

  const total = db.prepare('SELECT total_changes() AS count')
  function write(sql, ...args) {
    const before = total.get().count
    if (db.prepare(sql).run(...args).changes !== 1 || total.get().count !== before + 1) unavailable()
  }

  const values = [state.sequence, state.authority, organizationId, candidate.id, candidate.binding,
    candidate.site_id, candidate.spki_sha256, candidate.approved_by, candidate.approved_at]
  const matches = `singleton = 1 AND sequence = ? AND authority = ? AND organization_id = ?
    AND id = ? AND binding = ? AND site_id = ? AND spki_sha256 = ? AND actor = ? AND recorded_at = ?`
  write(`INSERT INTO main.${permit} VALUES (1, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)`, ...values)
  update()
  // Only the review trigger can advance to phase 1. Open the audit window after
  // all review side effects finish. auditWriter requires exactly one change.
  write(`UPDATE main.${permit} SET phase = 2 WHERE phase = 1 AND ${matches}`, ...values)
  audit()
  write(`DELETE FROM main.${permit} WHERE phase = 2 AND ${matches}`, ...values)
}
