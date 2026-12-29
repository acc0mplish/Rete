import { createHash } from 'node:crypto'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const unavailable = () => fail(503, 'unavailable')
const table = 'installation_retention_receipt'
const stream = 'organization_id = ? AND id = ? AND generation = ?'
const digest = values => createHash('sha256').update(JSON.stringify(values)).digest('hex')

export function createInstallationRetentionReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS ${table} (
      organization_id TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL,
      enrollment_sequence INTEGER NOT NULL,
      operation_id TEXT NOT NULL CHECK (length(operation_id) = 36),
      expected_revision INTEGER NOT NULL CHECK (expected_revision BETWEEN 0 AND ${Number.MAX_SAFE_INTEGER - 1}),
      proof_reference TEXT NOT NULL CHECK (length(proof_reference) = 36),
      integrity TEXT NOT NULL CHECK (length(integrity) = 64),
      PRIMARY KEY (organization_id, id, generation, operation_id),
      UNIQUE (organization_id, id, generation, proof_reference)
    ) STRICT, WITHOUT ROWID;
    CREATE INDEX IF NOT EXISTS installation_retention_enrollment ON ${table}(enrollment_sequence);
    CREATE INDEX IF NOT EXISTS installation_retention_binding ON ${table}(binding);
    CREATE TRIGGER IF NOT EXISTS installation_retention_no_replace
      BEFORE INSERT ON ${table} WHEN EXISTS (
        SELECT 1 FROM ${table}
        WHERE organization_id = NEW.organization_id AND id = NEW.id AND generation = NEW.generation
          AND (operation_id = NEW.operation_id OR proof_reference = NEW.proof_reference)
      )
      BEGIN SELECT RAISE(ABORT, 'immutable installation retention receipt'); END;
    CREATE TRIGGER IF NOT EXISTS installation_retention_no_update
      BEFORE UPDATE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'immutable installation retention receipt'); END;
    CREATE TRIGGER IF NOT EXISTS installation_retention_no_delete
      BEFORE DELETE ON ${table}
      BEGIN SELECT RAISE(ABORT, 'immutable installation retention receipt'); END;
  `)
  const rows = db.prepare(`
    SELECT * FROM ${table}
    WHERE (${stream}) OR binding = ? OR enrollment_sequence = ?
  `)
  const priorEnrollment = db.prepare(`
    SELECT 1 FROM enrollment_event e
    WHERE e.id = ? AND e.generation = ? AND e.sequence = ?
      AND e.kind IN ('registered', 'baseline', 'moved', 'replaced', 'reactivated')
      AND EXISTS (
        SELECT 1 FROM enrollment_event m WHERE m.id = e.id AND m.generation = e.generation
          AND m.kind = 'moved' AND m.site <> e.site AND m.sequence > e.sequence AND m.sequence <= ?
      )
  `)
  const find = db.prepare(`SELECT integrity FROM ${table} WHERE ${stream} AND operation_id = ?`)
  const insert = db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const total = db.prepare('SELECT total_changes() AS count')
  total.setReadBigInts(true)

  function inspect(key, binding, revision) {
    const operations = new Map()
    const previousOperations = new Set()
    const proofs = new Set()
    for (const row of rows.iterate(...key, binding.binding, binding.sequence)) {
      const [organization, id, generation] = key
      const { operation_id: operation, expected_revision: expected, proof_reference: proof } = row
      if (row.organization_id !== organization || row.id !== id || row.generation !== generation ||
          !isOperationId(row.binding) || !Number.isSafeInteger(row.enrollment_sequence) ||
          !isOperationId(operation) || !isOperationId(proof) || !Number.isSafeInteger(expected) ||
          expected < 0 || expected > revision || expected >= Number.MAX_SAFE_INTEGER ||
          operations.has(operation) || previousOperations.has(operation) || proofs.has(proof) ||
          row.integrity !== digest([...key, row.binding, row.enrollment_sequence, operation, expected, proof])) {
        unavailable()
      }
      proofs.add(proof)
      if (row.binding === binding.binding && row.enrollment_sequence === binding.sequence) {
        operations.set(operation, row)
        continue
      }
      // Only revision-zero refusals can outlive a move without a lifecycle journal.
      if (row.binding === binding.binding || expected !== 0 ||
          !priorEnrollment.get(id, generation, row.enrollment_sequence, binding.sequence)) unavailable()
      previousOperations.add(operation)
    }
    return { operations, previousOperations, proofs }
  }

  function append(key, binding, request) {
    const values = [...key, binding.binding, binding.sequence,
      request.operationId, request.expectedRevision, request.proofReference]
    const integrity = digest(values)
    try {
      const { count } = total.get()
      const result = insert.run(...values, integrity)
      if (result.changes !== 1 || total.get().count - count !== 1n ||
          find.get(...key, request.operationId)?.integrity !== integrity) unavailable()
    } catch {
      unavailable()
    }
  }

  return { inspect, append }
}
