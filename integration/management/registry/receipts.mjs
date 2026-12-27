import { createHash } from 'node:crypto'
import { fail, isDeviceId } from './validation.mjs'

const hash = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
export const actorHash = ({ issuer, subject, id }) => hash([issuer, subject, id])
export const snapshotHash = targets => hash(targets.map(({ id, generation }) => [id, generation]))
const missing = () => fail(404, 'not-found')

export function isOperationId(value) {
  return typeof value === 'string' && value.length === 36 &&
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(value)
}

export const receiptColumns = `
  operation_id, actor_hash, request_hash, completed_at, targets,
  CASE WHEN updated BETWEEN 0 AND 100 THEN updated ELSE -1 END AS updated,
  CASE WHEN target_count IS NULL OR target_count BETWEEN 1 AND 100
    THEN target_count ELSE -1 END AS target_count
`

const targetKeys = ['id', 'generation', 'binding', 'outcome']
const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)

export function receiptTargets(saved, owner, currentBinding) {
  if (!saved || saved.actor_hash !== owner || !isOperationId(saved.operation_id) ||
      !isHash(saved.request_hash) || saved.updated < 0) return null
  const completed = Date.parse(saved.completed_at)
  if (!Number.isFinite(completed) || new Date(completed).toISOString() !== saved.completed_at) return null

  let targets
  try {
    targets = JSON.parse(saved.targets)
  } catch {
    return null
  }
  if (!Array.isArray(targets) || targets.length < 1 || targets.length > 100 ||
      (saved.target_count !== null && saved.target_count !== targets.length)) return null

  const ids = new Set()
  const bindings = new Set()
  let site
  let updated = 0
  for (const target of targets) {
    if (!target || typeof target !== 'object' || Object.keys(target).length !== targetKeys.length ||
        !targetKeys.every(key => Object.hasOwn(target, key))) return null
    const { id, generation, binding, outcome } = target
    if (!isDeviceId(id) || /\s/u.test(id) || ids.has(id) || !Number.isSafeInteger(generation) ||
        generation < 1 || !isOperationId(binding) || bindings.has(binding) ||
        (outcome !== 'updated' && outcome !== 'unchanged')) return null
    const current = currentBinding(id, generation)
    if (!current || current.binding !== binding || (site !== undefined && site !== current.site)) return null
    site = current.site
    ids.add(id)
    bindings.add(binding)
    if (outcome === 'updated') updated++
  }
  return updated === saved.updated ? targets : null
}

export function reconcileReceipts(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS assignment_receipt (
      operation_id TEXT PRIMARY KEY,
      actor_hash TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      completed_at TEXT NOT NULL,
      updated INTEGER NOT NULL,
      targets TEXT NOT NULL,
      target_count INTEGER
    ) STRICT;
  `)
  if (!db.prepare('PRAGMA table_info(assignment_receipt)').all().some(column => column.name === 'target_count')) {
    db.exec('ALTER TABLE assignment_receipt ADD COLUMN target_count INTEGER')
  }
}

export function createReceipts(db, currentBinding) {
  const find = db.prepare(`SELECT ${receiptColumns} FROM assignment_receipt WHERE operation_id = ?`)
  const insert = db.prepare(`
    INSERT INTO assignment_receipt
      (operation_id, actor_hash, request_hash, completed_at, updated, targets, target_count)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)

  function authorize(scope, saved) {
    const targets = receiptTargets(saved, actorHash(scope.configured),
      (id, generation) => currentBinding(scope, id, generation))
    if (!targets) missing()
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
      const result = insert.run(operationId, actorHash(configured), hash(body), completedAt,
        updated, JSON.stringify(targets), targets.length)
      if (result.changes !== 1) throw new Error('receipt insertion failed')
    },
  }
}
