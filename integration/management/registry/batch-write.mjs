import { requireReportWrite } from './report-write.mjs'

const batchColumns = new Map([
  ['report_watch_batch_audit', ['operation_id', 'actor_hash', 'recorded_at', 'action', 'target_count']],
  ['report_watch_batch_retry', ['operation_id', 'parent_operation_id', 'parent_snapshot_hash', 'checked_at']],
  ['report_watch_device_audit', ['operation_id', 'actor_hash', 'id', 'generation', 'recorded_at']],
  ['report_watch_history_audit', ['actor_hash', 'recorded_at', 'returned_count']],
])

export function createBatchWrites(db) {
  let pending

  function prepare(table, columns) {
    const allowed = batchColumns.get(table)
    if (!allowed || !Array.isArray(columns) || columns.length !== allowed.length ||
        allowed.some((column, index) => column !== columns[index])) {
      throw new Error('Invalid batch write target')
    }

    const names = allowed.join(', ')
    const placeholders = allowed.map(() => '?').join(', ')
    const insert = db.prepare(`INSERT INTO ${table} (${names}) VALUES (${placeholders})`)
    const read = db.prepare(`SELECT ${names} FROM ${table} WHERE rowid = ?`)
    const totalChanges = db.prepare('SELECT total_changes() AS count')

    return (...values) => {
      const before = totalChanges.get().count
      const inserted = insert.run(...values)
      requireReportWrite(inserted)
      if (totalChanges.get().count - before !== 1) throw new Error('Batch write mismatch')

      const check = () => {
        const saved = read.get(inserted.lastInsertRowid)
        if (!saved || allowed.some((column, index) => saved[column] !== values[index])) {
          throw new Error('Batch write mismatch')
        }
      }
      check()
      pending?.push(check)
    }
  }

  function verify(operation) {
    if (pending) throw new Error('Nested batch write verification')
    pending = []
    try {
      const result = operation()
      for (const check of pending) check()
      return result
    } finally {
      pending = undefined
    }
  }

  return { prepare, verify }
}
