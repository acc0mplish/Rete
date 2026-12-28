const readColumns = ['organization_id', 'actor_hash', 'recorded_at', 'returned_count']
const auditColumns = new Map([
  ['member_scope_read_audit', readColumns],
  ['team_book_audit_access', readColumns],
  ['team_book_audit', [
    'organization_id', 'actor_hash', 'action', 'recorded_at', 'id', 'team_id',
    'site_id', 'generation', 'expires_at', 'grant_id', 'returned_count',
  ]],
])

export function prepareAccessAudit(db, table) {
  const columns = auditColumns.get(table)
  if (!columns) throw new TypeError('Unknown access audit table')

  const columnList = columns.join(', ')
  const placeholders = columns.map(() => '?').join(', ')
  const insert = db.prepare(`INSERT INTO ${table} (${columnList}) VALUES (${placeholders})`)
  const read = db.prepare(`SELECT ${columnList} FROM ${table} WHERE rowid = ?`)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  return {
    write(...values) {
      const before = totalChanges.get().count
      const { changes, lastInsertRowid } = insert.run(...values)
      if (changes !== 1 || totalChanges.get().count - before !== 1) return false

      const saved = read.get(lastInsertRowid)
      return saved !== undefined && columns.every((column, index) => saved[column] === values[index])
    },
  }
}
