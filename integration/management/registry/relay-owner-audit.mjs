import { unavailable } from './relay-incident-state.mjs'

export function createRelayOwnerAudit(db) {
  const read = db.prepare('INSERT INTO relay_owner_read_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const change = db.prepare('INSERT INTO relay_owner_change_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)')
  const reads = db.prepare('SELECT * FROM relay_owner_read_audit ORDER BY sequence')
  const changes = db.prepare('SELECT * FROM relay_owner_change_audit ORDER BY sequence')

  function append(statement, previous, row) {
    const sequence = previous.length + 1
    if (!Number.isSafeInteger(sequence) || statement.run(sequence, ...row).changes !== 1) unavailable()
    previous.push([sequence, ...row])
  }

  return {
    readRows: () => reads.all().map(Object.values),
    changeRows: () => changes.all().map(Object.values),
    recordRead: (previous, row) => append(read, previous, row),
    recordChange: (previous, row) => append(change, previous, row),
  }
}
