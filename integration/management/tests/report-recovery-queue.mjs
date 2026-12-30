import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { DatabaseSync } from 'node:sqlite'

const digest = payload => createHash('sha256').update(payload).digest('hex')

export function queueManifest(items) {
  return items.map(item => ({ key: item.key, hash: digest(JSON.stringify(item)) }))
}

export function openRecoveryQueue(path, items) {
  const db = new DatabaseSync(path)
  try {
    if (items !== undefined) {
      db.exec(`
        CREATE TABLE pending (
          position INTEGER PRIMARY KEY CHECK (position > 0),
          key TEXT NOT NULL UNIQUE,
          payload TEXT NOT NULL
        ) STRICT;
        BEGIN IMMEDIATE;
      `)
      const insert = db.prepare('INSERT INTO pending VALUES (?, ?, ?)')
      items.forEach((item, index) => insert.run(index + 1, item.key, JSON.stringify(item)))
      db.exec('COMMIT')
    }

    const rows = db.prepare('SELECT * FROM pending ORDER BY position')
    const first = db.prepare('SELECT * FROM pending ORDER BY position LIMIT 1')
    const remove = db.prepare('DELETE FROM pending WHERE position = ? AND key = ?')
    return {
      verify(manifest) {
        const saved = rows.all()
        assert.equal(saved.length, manifest.length, 'missing or unexpected queued items')
        saved.forEach(({ position, key, payload }, index) => {
          assert.equal(position, index + 1, 'queue position gap')
          assert.equal(key, manifest[index].key, 'queue identity mismatch')
          assert.equal(digest(payload), manifest[index].hash, 'queue payload mismatch')
        })
        return saved.length
      },
      drainOne(position, consume) {
        const row = first.get()
        assert.equal(row?.position, position, 'missing or out-of-order pending item')
        const item = JSON.parse(row.payload)
        assert.equal(item.key, row.key, 'queue payload identity mismatch')
        const result = consume(item)
        assert.equal(remove.run(position, row.key).changes, 1, 'queue acknowledgement missing')
        return result
      },
      close() {
        db.close()
      },
    }
  } catch (error) {
    db.close()
    throw error
  }
}
