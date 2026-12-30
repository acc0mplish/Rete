import { digest, requireState, validateSnapshots } from './catalog.mjs'
import { validTime } from '../directory-normalize.mjs'

const maxBytes = 8 * 1024 * 1024
const schema = `CREATE TABLE directory_authority_v1 (
  singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
  payload TEXT NOT NULL CHECK (length(CAST(payload AS BLOB)) BETWEEN 1 AND ${maxBytes}),
  seal TEXT NOT NULL CHECK (length(seal) = 64)
) STRICT`

export function transaction(db, operation) {
  requireState(db.isTransaction === false)
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) db.exec('ROLLBACK')
    throw error
  }
}

function checkSchema(db, initialize) {
  const objects = db.prepare(`
    SELECT type, name, CASE WHEN length(sql) <= 4096 THEN sql END AS sql
    FROM main.sqlite_schema LIMIT 2
  `).all()
  if (initialize) {
    requireState(objects.length === 0)
    db.exec(schema)
    return
  }
  requireState(objects.length === 1 && objects[0].type === 'table' &&
    objects[0].name === 'directory_authority_v1' && objects[0].sql === schema)
}

export function readState(db, catalog, minimumGeneration) {
  checkSchema(db, false)
  const rows = db.prepare(`
    SELECT singleton,
           CASE WHEN length(CAST(payload AS BLOB)) <= ${maxBytes} THEN payload END AS payload,
           CASE WHEN length(CAST(seal AS BLOB)) = 64 THEN seal END AS seal
    FROM main.directory_authority_v1 LIMIT 2
  `).all()
  const row = rows[0]
  requireState(rows.length === 1 && row.singleton === 1 && typeof row.payload === 'string' &&
    row.seal === digest(['rete.directory.state.v1', row.payload]))
  const state = JSON.parse(row.payload)
  requireState(Array.isArray(state) && state.length === 5 && JSON.stringify(state) === row.payload)
  const [binding, generation, createdAt, observedAt, snapshots] = state
  requireState(binding === catalog.binding && Number.isSafeInteger(generation) &&
    generation >= minimumGeneration && validTime(createdAt) && validTime(observedAt) &&
    observedAt >= createdAt)
  validateSnapshots(catalog, snapshots, generation, observedAt)
  const authority = digest([binding, generation, createdAt, snapshots])
  return { generation, createdAt, observedAt, snapshots, authority, seal: row.seal }
}

function encode(catalog, { generation, createdAt, observedAt, snapshots }) {
  const payload = JSON.stringify([catalog.binding, generation, createdAt, observedAt, snapshots])
  requireState(Buffer.byteLength(payload) <= maxBytes)
  return [payload, digest(['rete.directory.state.v1', payload])]
}

export function initializeState(db, catalog, now) {
  checkSchema(db, true)
  const snapshots = Array.from(catalog.providers.values(), () => [0, []])
  const encoded = encode(catalog, { generation: 0, createdAt: now, observedAt: now, snapshots })
  requireState(db.prepare('INSERT INTO main.directory_authority_v1 VALUES (1, ?, ?)')
    .run(...encoded).changes === 1)
  return encoded[1]
}

export function writeState(db, catalog, previous, next) {
  const encoded = encode(catalog, next)
  requireState(db.prepare(`
    UPDATE main.directory_authority_v1 SET payload = ?, seal = ?
    WHERE singleton = 1 AND seal = ?
  `).run(...encoded, previous.seal).changes === 1)
  return encoded[1]
}
