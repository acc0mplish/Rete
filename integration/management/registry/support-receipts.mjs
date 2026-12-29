import { fail } from './validation.mjs'

export function supportTransaction(db, operation, begin = 'BEGIN IMMEDIATE') {
  try {
    db.exec(begin)
  } catch {
    fail(503, 'unavailable')
  }
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    if (typeof error.status === 'number') throw error
    fail(503, 'unavailable')
  }
}

export function requireSupportWrite(result) {
  if (result.changes !== 1) fail(503, 'unavailable')
}

export function prepareSupportReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS support_receipt (
      binding TEXT NOT NULL,
      revision INTEGER NOT NULL CHECK (revision > 0),
      action TEXT NOT NULL CHECK (action IN
        ('open','claim','controller-ack','host-ack','revoke','host-stop','offboard')),
      actor_hash TEXT NOT NULL,
      authority_revision_hash TEXT NOT NULL,
      prior_owner_hash TEXT,
      recorded_at TEXT NOT NULL,
      PRIMARY KEY (binding, revision)
    ) STRICT;
  `)
  const insert = db.prepare('INSERT INTO support_receipt VALUES (?, ?, ?, ?, ?, ?, ?)')
  return (row, action, actor, authorityRevisionHash, priorOwner) => {
    requireSupportWrite(insert.run(
      row.binding, row.revision, action, actor, authorityRevisionHash, priorOwner, new Date().toISOString(),
    ))
  }
}
