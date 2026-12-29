import { fail } from './registry/validation.mjs'

export function prepareAuditReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS audit_export_receipts (
      correlation_id TEXT PRIMARY KEY NOT NULL,
      issuer TEXT,
      subject TEXT,
      role TEXT,
      scope TEXT,
      recorded_at INTEGER NOT NULL,
      outcome TEXT NOT NULL CHECK (outcome IN ('exported', 'denied', 'unavailable')),
      row_count INTEGER NOT NULL CHECK (row_count BETWEEN 0 AND 100),
      CHECK (outcome = 'exported' OR (scope IS NULL AND row_count = 0))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS audit_permission_denials (
      correlation_id TEXT PRIMARY KEY NOT NULL,
      operation TEXT NOT NULL CHECK (operation IN ('query', 'export')),
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      role TEXT NOT NULL,
      scope TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    ) STRICT
  `)
  const insert = db.prepare('INSERT INTO audit_export_receipts VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const read = db.prepare(`
    SELECT correlation_id, issuer, subject, role, scope, recorded_at, outcome, row_count
    FROM audit_export_receipts WHERE correlation_id = ?
  `)
  const changes = db.prepare('SELECT total_changes() AS count')
  const insertDenial = db.prepare('INSERT INTO audit_permission_denials VALUES (?, ?, ?, ?, ?, ?, ?)')
  const readDenial = db.prepare(`
    SELECT correlation_id, operation, issuer, subject, role, scope, recorded_at
    FROM audit_permission_denials WHERE correlation_id = ?
  `)
  function persist(statement, lookup, values) {
    const before = changes.get().count
    if (statement.run(...values).changes !== 1 || changes.get().count - before !== 1) fail(503, 'unavailable')
    const saved = lookup.get(values[0])
    if (!saved || Object.values(saved).some((value, index) => value !== values[index])) fail(503, 'unavailable')
  }
  function permissionDenial(correlationId, operation, { actor, receiptScope }, time) {
    persist(insertDenial, readDenial, [
      correlationId, operation, actor.issuer, actor.subject, actor.role, receiptScope, time,
    ])
  }
  function receipt({ correlationId, actor, scope, time, outcome, rowCount }) {
    const values = [
      correlationId, actor?.issuer ?? null, actor?.subject ?? null, actor?.role ?? null,
      scope, time, outcome, rowCount,
    ]
    persist(insert, read, values)
  }
  return { receipt, permissionDenial }
}
