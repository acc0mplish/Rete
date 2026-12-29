import { createHash } from 'node:crypto'
import { createBatchBuilds } from './batch-builds.mjs'
import { createBatchDevice, parseBatchDevice } from './batch-device.mjs'
import { prepareBatchIntegrity } from './batch-integrity.mjs'
import { createBatchLinks, reconcileBatchLinks } from './batch-links.mjs'
import { createBatchRetry, reconcileBatchRetry } from './batch-retry.mjs'
import { createBatchVersions } from './batch-versions.mjs'
import { createBatchWrites } from './batch-write.mjs'
import { actorHash, isOperationId, snapshotHash } from './receipts.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail, isDeviceId } from './validation.mjs'

const missing = () => fail(404, 'not-found')
const stale = () => fail(409, 'stale-watch-batch')
const invalid = () => fail(400, 'invalid-watch-batch')
const unavailable = () => fail(503, 'unavailable')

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
    CREATE INDEX IF NOT EXISTS report_watch_batch_audit_start
      ON report_watch_batch_audit (operation_id) WHERE action = 'start';
  `)
  reconcileBatchRetry(db)
  reconcileBatchLinks(db)
}

function requireCreatedTargets(actual, expected) {
  if (actual?.length !== expected.length || !actual.every((row, ordinal) => {
    const target = expected[ordinal]
    return row.id === target.id && row.generation === target.generation && row.binding === target.binding &&
      row.watch_id === target.watchId && row.exclusion === target.exclusion
  })) throw new Error('Stored watch batch targets differ from the requested targets')
  return actual
}

export function createBatchWatch({
  db, scope, inScope, findBound, assignments, reportWatches, transact: rawTransact, outages,
}) {
  const writes = createBatchWrites(db)
  const transact = operation => rawTransact(() => writes.verify(operation))
  const find = db.prepare('SELECT * FROM report_watch_batch WHERE operation_id = ?')
  const integrity = prepareBatchIntegrity(db)
  const readDevice = createBatchDevice(db, outages, reportWatches, writes)
  const readBuilds = createBatchBuilds(db)
  const readVersions = createBatchVersions(db)
  const insert = db.prepare('INSERT INTO report_watch_batch VALUES (?, ?, ?, ?)')
  const insertTarget = db.prepare('INSERT INTO report_watch_batch_target VALUES (?, ?, ?, ?, ?, ?, ?)')
  const audit = writes.prepare('report_watch_batch_audit', [
    'operation_id', 'actor_hash', 'recorded_at', 'action', 'target_count',
  ])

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

  function authorize(access, batch, actor, savedTargets, includeVersions) {
    if (!batch || batch.actor_hash !== actor) missing()
    const rows = integrity.readExisting(batch)
    if (!rows) {
      if (includeVersions) unavailable()
      missing()
    }
    for (const row of rows) {
      let saved
      try {
        saved = current(access, row.id)
      } catch (error) {
        if (savedTargets && error.code === 'ERR_OUT_OF_RANGE') unavailable()
        throw error
      }
      if (saved.binding !== row.binding || saved.generation !== row.generation) missing()
      savedTargets?.push(saved)
    }
    return rows
  }

  function result(access, batch, rows, now, includeAttempts, includeFollowUp, savedTargets, includeVersions) {
    const hash = snapshotHash(rows)
    const builds = savedTargets && !includeVersions ? readBuilds(savedTargets) : undefined
    const followUp = includeFollowUp === true || builds || includeVersions ? [] : undefined
    const attempts = includeAttempts === true ? [] : undefined
    const items = rows.map((row, ordinal) => {
      const { id, generation, binding, watch_id: watchId, exclusion } = row
      if (followUp) {
        let device
        try {
          device = readDevice(access, batch, hash, row, savedTargets?.[ordinal] ?? findBound.get(id), now)
        } catch (error) {
          if (includeVersions && (error.code === 'not-found' || error.code === 'ERR_OUT_OF_RANGE')) unavailable()
          throw error
        }
        const { item, status, lastReportAt, lastSequence } = device
        followUp.push({ id, status, lastReportAt, lastSequence })
        return item
      }
      const watch = watchId === null
        ? { state: exclusion, finishedAt: null, sequence: null }
        : attempts
          ? reportWatches.readAttemptsForBatch(findBound.get(id), watchId, now)
          : reportWatches.readForBatch(binding, watchId, now)
      if (attempts) attempts.push({ id, watchId, attempts: watch.attempts ?? [] })
      const { state, finishedAt, sequence } = watch
      return { id, generation, state, watchId, finishedAt, sequence }
    })
    const versions = includeVersions && readVersions(batch.operation_id, rows, savedTargets, items)
    return {
      scopeRevision: access.revision, operationId: batch.operation_id,
      startedAt: batch.started_at, snapshotHash: hash, items,
      ...(attempts ? { asOf: now, attempts } : {}),
      ...(followUp ? { asOf: now, followUp } : {}),
      ...(builds ? { builds } : {}),
      ...(versions ? { versions } : {}),
    }
  }

  function recordAudit(batch, now, action, count) {
    audit(batch.operation_id, batch.actor_hash, now, action, count)
  }

  function readAndAudit(access, batch, rows, now, action, includeAttempts, includeFollowUp, savedTargets, includeVersions) {
    const response = result(access, batch, rows, now, includeAttempts, includeFollowUp, savedTargets, includeVersions)
    recordAudit(batch, now, action, rows.length)
    return response
  }

  function create(operationId, actor, hash, now, saved) {
    // Both start and legacy retry create here. Rollout tables may be
    // installed by another connection after this registry was opened.
    for (const table of ['rollout_retry', 'rollout_snapshot']) {
      if (db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?").get(table) &&
          db.prepare(`SELECT 1 FROM ${table} WHERE operation_id = ?`).get(operationId)) stale()
    }
    requireReportWrite(insert.run(operationId, actor, hash, now))
    const expected = saved.map((row, ordinal) => {
      const { watchId, exclusion } = reportWatches.startForBatch(row, actor, now)
      requireReportWrite(insertTarget.run(operationId, ordinal, row.id, row.generation, row.binding, watchId, exclusion))
      return { id: row.id, generation: row.generation, binding: row.binding, watchId, exclusion }
    })
    audit(operationId, actor, now, 'start', expected.length)
    const created = find.get(operationId)
    if (!created || created.actor_hash !== actor || created.request_hash !== hash || created.started_at !== now) {
      throw new Error('Stored watch batch differs from the request')
    }
    const rows = requireCreatedTargets(integrity.readExisting(created), expected)
    return { batch: created, rows }
  }

  const { isRetry, retryWatchBatch } = createBatchRetry({
    db, writes, transact, administrator, find, authorize, current, readDevice, create, recordAudit, readAndAudit, result,
  })
  const readLinks = createBatchLinks(db, find, authorize)

  return {
    retryWatchBatch,
    startWatchBatch(member, body) {
      return transact(() => {
        const access = administrator(member)
        const { operationId, versions, hash } = parseRequest(body)
        const actor = actorHash(access.configured)
        const now = new Date().toISOString()
        const batch = find.get(operationId)
        if (batch) {
          const rows = authorize(access, batch, actor)
          if (isRetry(operationId) || hash !== batch.request_hash) stale()
          return readAndAudit(access, batch, rows, now, 'replay')
        }

        const ids = [...versions.keys()]
        const saved = ids.map(id => current(access, id))
        const metadata = assignments.projectScoped(ids, true)
        for (const [id, editVersion] of versions) {
          if (metadata.get(id).editVersion !== editVersion) stale()
        }
        const { batch: created, rows } = create(operationId, actor, hash, now, saved)
        return result(access, created, rows, now)
      })
    },
    watchBatch(member, operationId, includeAttempts, includeFollowUp, includeBuilds, includeLinks, includeVersions) {
      return transact(() => {
        const access = administrator(member)
        if (!isOperationId(operationId)) missing()
        const versions = includeVersions === true
        const modes = [includeAttempts, includeFollowUp, includeBuilds, includeLinks, versions]
        if (modes.filter(mode => mode === true).length > 1) invalid()
        const batch = find.get(operationId)
        const savedTargets = includeBuilds === true || versions ? [] : undefined
        const actor = actorHash(access.configured)
        const rows = authorize(access, batch, actor, savedTargets, versions)
        const now = new Date().toISOString()
        if (includeLinks === true) {
          const { links, related } = readLinks(access, batch, rows, actor)
          const response = readAndAudit(access, batch, rows, now, 'read')
          for (const target of related) recordAudit(target.batch, now, 'read', target.rows.length)
          return { ...response, links }
        }
        return readAndAudit(access, batch, rows, now, 'read',
          includeAttempts, includeFollowUp, savedTargets, versions)
      })
    },
    batchDevice(member, params) {
      return transact(() => {
        const access = administrator(member)
        const { operationId, id } = parseBatchDevice(params)
        const batch = find.get(operationId)
        let rows, saved
        try {
          rows = authorize(access, batch, actorHash(access.configured))
          saved = current(access, id)
        } catch (error) {
          if (error.code === 'ERR_OUT_OF_RANGE') missing()
          throw error
        }
        const target = rows.find(row => row.id === id)
        if (!target) missing()
        return readDevice(access, batch, snapshotHash(rows), target, saved, new Date().toISOString())
      })
    },
  }
}
