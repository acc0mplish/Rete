import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

export function reconcileFirstReceipt(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS first_receipt (
      binding TEXT PRIMARY KEY NOT NULL,
      generation INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      received_at TEXT NOT NULL
    ) STRICT;
    DELETE FROM first_receipt
    WHERE NOT EXISTS (SELECT 1 FROM assignment WHERE assignment.binding = first_receipt.binding);
  `)
}

export function createFirstReceipt(db) {
  const find = db.prepare('SELECT generation, sequence, received_at FROM first_receipt WHERE binding = ?')
  find.setReadBigInts(true)
  const insert = db.prepare(`
    INSERT INTO first_receipt (binding, generation, sequence, received_at) VALUES (?, ?, ?, ?)
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  return {
    preserve({ binding }) {
      const before = find.get(binding)
      return () => {
        const after = find.get(binding)
        if (before?.generation !== after?.generation ||
            before?.sequence !== after?.sequence ||
            before?.received_at !== after?.received_at) fail(503, 'unavailable')
      }
    },
    read(saved) {
      const receipt = find.get(saved.binding)
      if (!receipt) return null
      const generation = Number(receipt.generation)
      const sequence = Number(receipt.sequence)
      const receivedAt = receipt.received_at
      const time = Date.parse(receivedAt)
      if (!Number.isSafeInteger(generation) || generation < 1 || generation !== saved.generation ||
          !Number.isSafeInteger(sequence) || sequence < 1 || sequence > saved.sequence ||
          saved.received_at === null || !Number.isFinite(time) || new Date(time).toISOString() !== receivedAt ||
          (sequence === saved.sequence && receivedAt !== saved.received_at)) fail(503, 'unavailable')
      return { generation, sequence, receivedAt }
    },
    write(saved, sequence, receivedAt) {
      const before = totalChanges.get().count
      requireReportWrite(insert.run(saved.binding, saved.generation, sequence, receivedAt))
      if (totalChanges.get().count - before !== 1) fail(503, 'unavailable')
      const receipt = find.get(saved.binding)
      if (!receipt || receipt.generation !== BigInt(saved.generation) ||
          receipt.sequence !== BigInt(sequence) || receipt.received_at !== receivedAt) {
        throw new Error('First receipt write did not persist expected values')
      }
    },
  }
}
