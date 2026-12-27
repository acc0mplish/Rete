import { createHash } from 'node:crypto'
import { fail } from './validation.mjs'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const actorHash = ({ issuer, subject, id }) => hash([issuer, subject, id])
export const snapshotHash = targets => hash(targets.map(({ id, generation }) => [id, generation]))
const missing = () => fail(404, 'not-found')

export function isOperationId(value) {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export function reconcileReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assignment_receipt (
      operation_id TEXT PRIMARY KEY,
      actor_hash TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      updated INTEGER NOT NULL,
      targets TEXT NOT NULL
    ) STRICT;
  `)
}

export function createReceipts(db, currentBinding) {
  const find = db.prepare('SELECT * FROM assignment_receipt WHERE operation_id = ?')
  const insert = db.prepare(`
    INSERT INTO assignment_receipt (operation_id, actor_hash, request_hash, completed_at, updated, targets)
    VALUES (?, ?, ?, ?, ?, ?)
  `)

  function authorize(scope, saved) {
    if (!saved || saved.actor_hash !== actorHash(scope.configured)) missing()
    const targets = JSON.parse(saved.targets)
    for (const { id, binding } of targets) {
      if (currentBinding(scope, id) !== binding) missing()
    }
    return targets
  }

  return {
    read(scope, operationId) {
      if (!scope.admin) fail(403, 'forbidden')
      if (!isOperationId(operationId)) missing()
      const saved = find.get(operationId)
      const targets = authorize(scope, saved)
      return {
        operationId, completedAt: saved.completed_at, updated: saved.updated,
        snapshotHash: snapshotHash(targets),
        targets: targets.map(({ id, generation, outcome }) => ({ id, generation, outcome })),
      }
    },
    replay(scope, operationId, body) {
      const saved = find.get(operationId)
      if (!saved) return null
      authorize(scope, saved)
      if (saved.request_hash !== hash(body ?? null)) fail(409, 'stale-assignment')
      return { updated: saved.updated }
    },
    save(configured, body, { operationId, completedAt, updated, targets }) {
      insert.run(operationId, actorHash(configured), hash(body), completedAt, updated, JSON.stringify(targets))
    },
  }
}
