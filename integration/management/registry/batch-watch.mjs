import { createHash } from 'node:crypto'
import { actorHash, isOperationId, snapshotHash } from './receipts.mjs'
import { fail, isDeviceId } from './validation.mjs'

const missing = () => fail(404, 'not-found')
const stale = () => fail(409, 'stale-watch-batch')
const invalid = () => fail(400, 'invalid-watch-batch')

function hasKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    [Object.prototype, null].includes(Object.getPrototypeOf(value)) &&
    Reflect.ownKeys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

function parseRequest(body) {
  if (!hasKeys(body, ['operationId', 'targets']) || !isOperationId(body.operationId) ||
      !Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > 100) invalid()
  const versions = new Map()
  for (const target of body.targets) {
    if (!hasKeys(target, ['id', 'editVersion']) || !isDeviceId(target.id) || versions.has(target.id) ||
        typeof target.editVersion !== 'string' || target.editVersion.length !== 64 ||
        !/^[0-9a-f]{64}$/.test(target.editVersion)) invalid()
    versions.set(target.id, target.editVersion)
  }
  const hash = createHash('sha256').update(JSON.stringify([...versions])).digest('hex')
  return { operationId: body.operationId, versions, hash }
}

export function reconcileBatchWatch(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch_batch (
      operation_id TEXT PRIMARY KEY,
      actor_hash TEXT NOT NULL,
      request_hash TEXT NOT NULL,
      started_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_watch_batch_actor_order
      ON report_watch_batch (actor_hash, started_at DESC, operation_id ASC);
    CREATE TABLE IF NOT EXISTS report_watch_batch_target (
      operation_id TEXT NOT NULL REFERENCES report_watch_batch(operation_id),
      ordinal INTEGER NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL,
      watch_id TEXT UNIQUE REFERENCES report_watch(operation_id),
      exclusion TEXT CHECK (exclusion IN ('suspended', 'busy')),
      PRIMARY KEY (operation_id, ordinal),
      CHECK ((watch_id IS NULL) <> (exclusion IS NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_watch_batch_audit (
      ordinal INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL REFERENCES report_watch_batch(operation_id),
      actor_hash TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('start', 'read', 'replay')),
      target_count INTEGER NOT NULL
    ) STRICT;
  `)
}

export function createBatchWatch({ db, scope, inScope, findBound, assignments, reportWatches, transact }) {
  const find = db.prepare('SELECT * FROM report_watch_batch WHERE operation_id = ?')
  const targets = db.prepare('SELECT * FROM report_watch_batch_target WHERE operation_id = ? ORDER BY ordinal')
  const insert = db.prepare('INSERT INTO report_watch_batch VALUES (?, ?, ?, ?)')
  const insertTarget = db.prepare('INSERT INTO report_watch_batch_target VALUES (?, ?, ?, ?, ?, ?, ?)')
  const audit = db.prepare(`
    INSERT INTO report_watch_batch_audit (operation_id, actor_hash, recorded_at, action, target_count)
    VALUES (?, ?, ?, ?, ?)
  `)

  function administrator(member) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    return access
  }

  function current(access, id) {
    const saved = findBound.get(id)
    if (!saved || !inScope(saved, access.allowed)) missing()
    return saved
  }

  function authorize(access, batch, actor) {
    if (!batch || batch.actor_hash !== actor) missing()
    const rows = targets.all(batch.operation_id)
    for (const row of rows) {
      const saved = current(access, row.id)
      if (saved.binding !== row.binding || saved.generation !== row.generation) missing()
    }
    return rows
  }

  function result(access, batch, rows, now, action) {
    const items = rows.map(({ id, generation, binding, watch_id: watchId, exclusion }) => {
      const { state, finishedAt, sequence } = watchId === null
        ? { state: exclusion, finishedAt: null, sequence: null }
        : reportWatches.readForBatch(binding, watchId, now)
      return { id, generation, state, watchId, finishedAt, sequence }
    })
    audit.run(batch.operation_id, batch.actor_hash, now, action, items.length)
    return {
      scopeRevision: access.revision, operationId: batch.operation_id,
      startedAt: batch.started_at, snapshotHash: snapshotHash(items), items,
    }
  }

  return {
    startWatchBatch(member, body) {
      return transact(() => {
        const access = administrator(member)
        const { operationId, versions, hash } = parseRequest(body)
        const actor = actorHash(access.configured)
        const now = new Date().toISOString()
        const batch = find.get(operationId)
        if (batch) {
          const rows = authorize(access, batch, actor)
          if (hash !== batch.request_hash) stale()
          return result(access, batch, rows, now, 'replay')
        }

        const ids = [...versions.keys()]
        const saved = ids.map(id => current(access, id))
        const metadata = assignments.projectScoped(ids, true)
        for (const [id, editVersion] of versions) {
          if (metadata.get(id).editVersion !== editVersion) stale()
        }
        insert.run(operationId, actor, hash, now)
        for (const [ordinal, row] of saved.entries()) {
          const { watchId, exclusion } = reportWatches.startForBatch(row, actor, now)
          insertTarget.run(operationId, ordinal, row.id, row.generation, row.binding, watchId, exclusion)
        }
        return result(access, find.get(operationId), targets.all(operationId), now, 'start')
      })
    },
    watchBatch(member, operationId) {
      return transact(() => {
        const access = administrator(member)
        if (!isOperationId(operationId)) missing()
        const batch = find.get(operationId)
        const rows = authorize(access, batch, actorHash(access.configured))
        return result(access, batch, rows, new Date().toISOString(), 'read')
      })
    },
  }
}
