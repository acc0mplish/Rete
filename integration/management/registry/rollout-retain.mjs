import { createHash } from 'node:crypto'
import { prepareBatchIntegrity } from './batch-integrity.mjs'
import { actorHash, isOperationId, snapshotHash } from './receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'
const hashRequest = (...fields) => createHash('sha256').update(JSON.stringify(fields)).digest('hex')
const invalid = () => fail(400, 'invalid-rollout')
const missing = () => fail(404, 'not-found')
const stale = () => fail(409, 'stale-rollout')
const unavailable = () => fail(503, 'unavailable')
const isHash = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const isGroup = value => value === null || (typeof value === 'string' && value.trim() !== '' &&
  [...value].length <= 64 && !/[\p{Cc}\p{Cs}]/u.test(value))
const isTimestamp = value => {
  const time = typeof value === 'string' && value.length === 24 ? Date.parse(value) : NaN
  return Number.isFinite(time) && new Date(time).toISOString() === value
}
export function groupHash(siteId, label) {
  return label === null ? null : createHash('sha256').update(JSON.stringify([siteId, label])).digest('hex')
}
export function reconcileRolloutRetain(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS rollout_snapshot (
      operation_id TEXT PRIMARY KEY, organization_id TEXT NOT NULL, actor_hash TEXT NOT NULL,
      site_id TEXT NOT NULL, group_label TEXT, group_id TEXT, cutoff_at TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL, request_hash TEXT NOT NULL,
      target_count INTEGER NOT NULL CHECK (target_count BETWEEN 1 AND 100), created_at TEXT NOT NULL,
      CHECK ((group_label IS NULL AND group_id IS NULL) OR (group_label IS NOT NULL AND group_id IS NOT NULL))
    ) STRICT;
    CREATE TABLE IF NOT EXISTS rollout_target (
      operation_id TEXT NOT NULL REFERENCES rollout_snapshot(operation_id),
      ordinal INTEGER NOT NULL CHECK (ordinal BETWEEN 0 AND 99), id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation BETWEEN 1 AND 9007199254740991),
      binding TEXT NOT NULL, watch_id TEXT,
      exclusion TEXT CHECK (exclusion IS NULL OR exclusion IN ('suspended', 'busy')),
      PRIMARY KEY (operation_id, ordinal), UNIQUE (operation_id, id),
      CHECK (exclusion IS NULL OR watch_id IS NULL)
    ) STRICT;
  `)
}
const retryExists = (db, id) => db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'rollout_retry'").get() &&
  db.prepare('SELECT 1 FROM rollout_retry WHERE operation_id = ?').get(id)
export function loadSnapshot(db, operationId) {
  if (!isOperationId(operationId)) return null
  const snapshot = db.prepare('SELECT * FROM rollout_snapshot WHERE operation_id = ?').get(operationId)
  if (!snapshot) return null
  if (retryExists(db, operationId)) unavailable()
  const targets = db.prepare('SELECT * FROM rollout_target WHERE operation_id = ? ORDER BY ordinal').all(operationId)
  const valid = isSiteId(snapshot.site_id) && isGroup(snapshot.group_label) &&
    snapshot.group_id === groupHash(snapshot.site_id, snapshot.group_label) &&
    isTimestamp(snapshot.cutoff_at) && isTimestamp(snapshot.created_at) && isHash(snapshot.actor_hash) &&
    isHash(snapshot.snapshot_hash) && isHash(snapshot.request_hash) &&
    snapshot.target_count >= 1 && snapshot.target_count <= 100 && targets.length === snapshot.target_count &&
    targets.every((row, ordinal) => row.ordinal === ordinal && isDeviceId(row.id) &&
      Number.isSafeInteger(row.generation) && row.generation >= 1 &&
      typeof row.binding === 'string' && row.binding.length > 0 &&
      (row.watch_id === null ? row.exclusion === null || ['suspended', 'busy'].includes(row.exclusion)
        : row.exclusion === null && isOperationId(row.watch_id))) &&
    new Set(targets.map(row => row.id)).size === targets.length &&
    snapshotHash(targets) === snapshot.snapshot_hash
  if (!valid) unavailable()
  const batch = db.prepare('SELECT * FROM report_watch_batch WHERE operation_id = ?').get(operationId)
  if (batch) {
    const origin = prepareBatchIntegrity(db).readExisting(batch)
    const fields = ['id', 'generation', 'binding', 'watch_id', 'exclusion']
    if (batch.actor_hash !== snapshot.actor_hash || origin?.length !== targets.length ||
        targets.some((row, i) => fields.some(key => row[key] !== origin[i][key]))) stale()
  } else if (targets.some(row => row.watch_id !== null || row.exclusion !== null)) stale()
  const frozen = targets.map(r => [r.id, r.generation, r.binding, r.watch_id, r.exclusion])
  if (snapshot.request_hash !== hashRequest(snapshot.organization_id, operationId,
    snapshot.site_id, snapshot.group_label, snapshot.cutoff_at, frozen)) unavailable()
  return { snapshot, targets }
}
function projectTarget({ id, generation, binding, watch_id, exclusion }) {
  return { id, generation, binding, watchId: watch_id, exclusion }
}
function project({ snapshot, targets }) {
  return { operationId: snapshot.operation_id, siteId: snapshot.site_id, group: snapshot.group_label,
    groupId: snapshot.group_id, cutoffAt: snapshot.cutoff_at, snapshotHash: snapshot.snapshot_hash,
    targetCount: snapshot.target_count, targets: targets.map(projectTarget) }
}
function parse(body) {
  if (body === null || typeof body !== 'object' || ![Object.prototype, null].includes(Object.getPrototypeOf(body))) invalid()
  const keys = Reflect.ownKeys(body)
  if (!['operationId', 'siteId', 'group'].every(key => Object.hasOwn(body, key)) ||
      keys.some(key => !['operationId', 'siteId', 'group', 'cutoffAt', 'targets'].includes(key)) ||
      !isOperationId(body.operationId) || !isSiteId(body.siteId) || !isGroup(body.group) ||
      (Object.hasOwn(body, 'cutoffAt') && !isTimestamp(body.cutoffAt))) invalid()
  let targets
  if (Object.hasOwn(body, 'targets')) {
    if (!Array.isArray(body.targets) || body.targets.length < 1 || body.targets.length > 100) invalid()
    const ids = new Set()
    targets = []
    for (let index = 0; index < body.targets.length; index++) {
      const target = body.targets[index]
      if (target === null || typeof target !== 'object' ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(target)) ||
          Reflect.ownKeys(target).length !== 2 || !Object.hasOwn(target, 'id') || !Object.hasOwn(target, 'generation') ||
          !isDeviceId(target.id) || ids.has(target.id) ||
          !Number.isSafeInteger(target.generation) || target.generation < 1) invalid()
      ids.add(target.id)
      targets.push({ id: target.id, generation: target.generation })
    }
  }
  return { operationId: body.operationId, siteId: body.siteId, group: body.group, cutoffAt: body.cutoffAt, targets }
}
export function defaultTransact(db, operation) {
  db.exec('BEGIN IMMEDIATE')
  try { const result = operation(); db.exec('COMMIT'); return result }
  catch (error) { db.exec('ROLLBACK'); throw error }
}
export function createRolloutRetain({ db, organizationId, transact }) {
  reconcileRolloutRetain(db)
  const run = transact ?? (operation => defaultTransact(db, operation))
  const findBatch = db.prepare('SELECT * FROM report_watch_batch WHERE operation_id = ?')
  const findCurrent = db.prepare(`SELECT i.id, i.generation, a.site, a.binding, a."group" AS group_label
    FROM installation AS i JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    WHERE i.id = ? AND i.active = 1`)
  const insertSnapshot = db.prepare(`INSERT INTO rollout_snapshot (operation_id, organization_id, actor_hash,
    site_id, group_label, group_id, cutoff_at, snapshot_hash, request_hash, target_count, created_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`)
  const insertTarget = db.prepare(`INSERT INTO rollout_target (operation_id, ordinal, id, generation, binding,
    watch_id, exclusion) VALUES (?, ?, ?, ?, ?, ?, ?)`)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  return {
    capture(access, body) {
      return run(() => {
        if (!access?.admin) fail(403, 'forbidden')
        const request = parse(body)
        if (!access.allowed.has(request.siteId)) missing()
        const actor = actorHash(access.configured)
        const batch = findBatch.get(request.operationId)
        if (batch && batch.actor_hash !== actor) missing()
        const existing = loadSnapshot(db, request.operationId)
        if (existing) {
          const { snapshot, targets } = existing
          if (snapshot.organization_id !== organizationId || snapshot.actor_hash !== actor ||
              snapshot.site_id !== request.siteId || snapshot.group_label !== request.group ||
              (request.cutoffAt !== undefined && snapshot.cutoff_at !== request.cutoffAt) ||
              (request.targets !== undefined && (request.targets.length !== targets.length ||
                request.targets.some((target, index) => target.id !== targets[index].id ||
                  target.generation !== targets[index].generation)))) stale()
          return project(existing)
        }
        if (retryExists(db, request.operationId)) stale()
        const now = new Date().toISOString()
        let rows, cutoffAt
        if (batch) {
          const saved = prepareBatchIntegrity(db).readExisting(batch)
          if (!saved || !isTimestamp(batch.started_at)) unavailable()
          if (request.targets !== undefined && (request.targets.length !== saved.length ||
              request.targets.some((target, index) => target.id !== saved[index].id ||
                target.generation !== saved[index].generation))) stale()
          rows = saved.map(projectTarget)
          cutoffAt = request.cutoffAt ?? batch.started_at
        } else {
          if (request.targets === undefined) missing()
          rows = request.targets.map(target => {
            const current = findCurrent.get(target.id)
            if (!current || current.generation !== target.generation) stale()
            return { id: target.id, generation: target.generation, binding: current.binding,
              watchId: null, exclusion: null }
          })
          cutoffAt = request.cutoffAt ?? now
        }
        for (const row of rows) {
          const current = findCurrent.get(row.id)
          if (!current || current.generation !== row.generation || current.binding !== row.binding ||
              current.site !== request.siteId || current.group_label !== request.group) stale()
        }
        const hash = snapshotHash(rows)
        const requestHash = hashRequest(organizationId, request.operationId, request.siteId, request.group,
          cutoffAt, rows.map(row => [row.id, row.generation, row.binding, row.watchId, row.exclusion]))
        const before = totalChanges.get().count
        const args = [request.operationId, organizationId, actor, request.siteId, request.group,
          groupHash(request.siteId, request.group), cutoffAt, hash, requestHash, rows.length, now]
        if (insertSnapshot.run(...args).changes !== 1) throw new Error('rollout snapshot insertion failed')
        for (const [ordinal, row] of rows.entries()) {
          if (insertTarget.run(request.operationId, ordinal, row.id, row.generation, row.binding,
            row.watchId, row.exclusion).changes !== 1) throw new Error('rollout target insertion failed')
        }
        if (totalChanges.get().count - before !== rows.length + 1) throw new Error('rollout snapshot write mismatch')
        const loaded = loadSnapshot(db, request.operationId)
        const saved = loaded?.snapshot
        if (!saved || args.slice(1).some((value, index) => saved[
          ['organization_id', 'actor_hash', 'site_id', 'group_label', 'group_id', 'cutoff_at', 'snapshot_hash',
            'request_hash', 'target_count', 'created_at'][index]] !== value)) {
          throw new Error('stored rollout snapshot differs from the request')
        }
        return project(loaded)
      })
    },
    read(access, operationId) {
      if (!access.admin) fail(403, 'forbidden')
      const loaded = loadSnapshot(db, operationId)
      if (!loaded || loaded.snapshot.organization_id !== organizationId) missing()
      if (!access.allowed.has(loaded.snapshot.site_id)) missing()
      return project(loaded)
    },
  }
}
