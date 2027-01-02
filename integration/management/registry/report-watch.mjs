import { createHash, randomUUID } from 'node:crypto'
import { prepareBatchAttemptIntegrity } from './batch-attempts.mjs'
import { requireWaitingWatch } from './lease-history.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

const duration = 900_000
const systemActor = 'system'

export function reconcileReportWatch(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch (
      ordinal INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL,
      operation_id TEXT NOT NULL UNIQUE,
      actor_hash TEXT NOT NULL,
      baseline_sequence INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('waiting', 'received', 'cancelled', 'expired', 'interrupted')),
      started_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      finished_at TEXT,
      sequence INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_watch_latest ON report_watch(binding, ordinal DESC);
    CREATE UNIQUE INDEX IF NOT EXISTS report_watch_waiting ON report_watch(binding) WHERE state = 'waiting';
    CREATE TABLE IF NOT EXISTS report_watch_audit (
      ordinal INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL,
      operation_id TEXT NOT NULL,
      actor TEXT NOT NULL,
      state TEXT NOT NULL,
      recorded_at TEXT NOT NULL,
      sequence INTEGER
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_watch_audit_operation_ordinal
      ON report_watch_audit(operation_id, ordinal);
  `)
}

function validate(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 3 ||
      !['action', 'operationId', 'revision'].every(key => Object.hasOwn(body, key)) ||
      !['start', 'cancel'].includes(body.action) || !isOperationId(body.operationId) ||
      typeof body.revision !== 'string' || body.revision.length !== 64 ||
      !/^[0-9a-f]{64}$/.test(body.revision)) fail(400, 'invalid-watch')
}

export function projectWatchFields(watch) {
  return {
    operationId: watch.operation_id,
    state: watch.state,
    startedAt: watch.started_at,
    expiresAt: watch.expires_at,
    finishedAt: watch.finished_at,
    sequence: watch.sequence,
  }
}

function project(watch, actor) {
  if (!watch) return null
  return {
    ...projectWatchFields(watch),
    canCancel: watch.state === 'waiting' && watch.actor_hash === actor,
  }
}

function requireStoredFields(row, expected) {
  if (!row || !Object.entries(expected).every(([field, value]) => row[field] === value)) {
    fail(503, 'unavailable')
  }
}

export function timeTransition(watch, now) {
  if (watch?.state !== 'waiting') return null
  if (now >= watch.expires_at) return { ...watch, state: 'expired', finished_at: watch.expires_at }
  if (now < watch.started_at) return { ...watch, state: 'interrupted', finished_at: watch.started_at }
  return null
}

export function createReportWatch(db, finishLease, readAttempts, watchEvidence = null) {
  const latest = db.prepare('SELECT * FROM report_watch WHERE binding = ? ORDER BY ordinal DESC LIMIT 1')
  const findById = db.prepare('SELECT * FROM report_watch WHERE operation_id = ? AND binding = ?')
  const requireAttemptIntegrity = prepareBatchAttemptIntegrity(db)
  const used = db.prepare('SELECT 1 FROM report_watch WHERE operation_id = ?')
  const insert = db.prepare(`
    INSERT INTO report_watch (id, generation, binding, operation_id, actor_hash,
      baseline_sequence, state, started_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, 'waiting', ?, ?)
  `)
  const insertScope = db.prepare('INSERT INTO report_watch_scope VALUES (?, ?, ?)')
  const finish = db.prepare('UPDATE report_watch SET state = ?, finished_at = ?, sequence = ? WHERE ordinal = ?')
  const audit = db.prepare(`
    INSERT INTO report_watch_audit (id, generation, binding, operation_id, actor, state, recorded_at, sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const readWatch = db.prepare('SELECT * FROM report_watch WHERE ordinal = ?')
  const readAudit = db.prepare('SELECT * FROM report_watch_audit WHERE ordinal = ?')
  const readScope = db.prepare('SELECT * FROM report_watch_scope WHERE operation_id = ?')

  function requireChangeCount(before, expected) {
    if (totalChanges.get().count - before !== expected) fail(503, 'unavailable')
  }

  function requireStoredAudit(ordinal, watch, actor, recordedAt) {
    requireStoredFields(readAudit.get(ordinal), {
      id: watch.id,
      generation: watch.generation,
      binding: watch.binding,
      operation_id: watch.operation_id,
      actor,
      state: watch.state,
      recorded_at: recordedAt,
      sequence: watch.sequence,
    })
  }

  function transition(watch, state, now, finishedAt = now, actor = systemActor, sequence = null) {
    const before = totalChanges.get().count
    requireReportWrite(finish.run(state, finishedAt, sequence, watch.ordinal))
    const recorded = audit.run(watch.id, watch.generation, watch.binding, watch.operation_id,
      actor, state, now, sequence)
    requireReportWrite(recorded)
    requireChangeCount(before, 2)
    finishLease(watch, state, now, sequence)
    const expected = { ...watch, state, finished_at: finishedAt, sequence }
    requireStoredFields(readWatch.get(watch.ordinal), expected)
    requireStoredAudit(recorded.lastInsertRowid, expected, actor, now)
    return expected
  }

  function settle(watch, now) {
    const projected = timeTransition(watch, now)
    return projected
      ? transition(watch, projected.state, now, projected.finished_at)
      : watch
  }

  function current(saved, now) {
    return settle(latest.get(saved.binding), now)
  }

  function start(saved, watch, operationId, actor, now) {
    if (watch?.operation_id === operationId) return watch.actor_hash === actor ? watch : null
    if (saved.report_suspended || watch?.state === 'waiting' || used.get(operationId)) return null
    const expiresAt = new Date(Date.parse(now) + duration).toISOString()
    const groupId = saved.group_label === null ? null
      : createHash('sha256').update(JSON.stringify([saved.site, saved.group_label])).digest('hex')
    const before = totalChanges.get().count
    const inserted = insert.run(saved.id, saved.generation, saved.binding, operationId, actor,
      saved.sequence, now, expiresAt)
    requireReportWrite(inserted)
    if (groupId !== null) {
      requireReportWrite(insertScope.run(operationId, saved.binding, groupId))
    }
    const recorded = audit.run(saved.id, saved.generation, saved.binding, operationId, actor, 'waiting', now, null)
    requireReportWrite(recorded)
    requireChangeCount(before, groupId === null ? 2 : 3)

    const stored = readWatch.get(inserted.lastInsertRowid)
    requireStoredFields(stored, {
      id: saved.id,
      generation: saved.generation,
      binding: saved.binding,
      operation_id: operationId,
      actor_hash: actor,
      baseline_sequence: saved.sequence,
      state: 'waiting',
      started_at: now,
      expires_at: expiresAt,
      finished_at: null,
      sequence: null,
    })
    requireStoredAudit(recorded.lastInsertRowid, stored, actor, now)
    const scope = readScope.get(operationId)
    if (groupId === null) {
      if (scope) fail(503, 'unavailable')
    } else {
      requireStoredFields(scope, { operation_id: operationId, binding: saved.binding, group_id: groupId })
    }
    if (watchEvidence) watchEvidence.clear(saved.binding)
    return stored
  }

  function cancel(watch, operationId, actor, now) {
    if (watch?.operation_id !== operationId || watch.actor_hash !== actor) return null
    if (watch.state === 'cancelled') return watch
    if (watch.state !== 'waiting') return null
    return transition(watch, 'cancelled', now, now, actor)
  }

  return {
    settle(saved, now) {
      current(saved, now)
    },
    startForBatch(saved, actor, now) {
      const watch = current(saved, now)
      if (saved.report_suspended) return { exclusion: 'suspended', watchId: null }
      if (watch?.state === 'waiting') return { exclusion: 'busy', watchId: null }
      let watchId = randomUUID()
      while (used.get(watchId)) watchId = randomUUID()
      start(saved, watch, watchId, actor, now)
      return { exclusion: null, watchId }
    },
    readForBatch(binding, watchId, now) {
      const watch = findById.get(watchId, binding)
      if (!watch) throw new Error('Missing batch report watch')
      return projectWatchFields(settle(watch, now))
    },
    readAttemptsForBatch(saved, watchId, now) {
      const watch = findById.get(watchId, saved.binding)
      if (!watch) fail(503, 'unavailable')
      requireAttemptIntegrity(watchId)
      const attempts = readAttempts(saved, watch, now)
      return { ...projectWatchFields(settle(watch, now)), attempts }
    },
    request(saved, administrator, revision, body, includeAttempts) {
      if (body !== undefined) validate(body)
      const now = new Date().toISOString()
      let watch = latest.get(saved.binding)
      const attempts = body === undefined && includeAttempts === true
        ? readAttempts(saved, watch, now)
        : undefined
      watch = settle(watch, now)
      const actor = actorHash(administrator)
      if (body !== undefined) {
        if (body.revision !== revision) return null
        watch = body.action === 'start'
          ? start(saved, watch, body.operationId, actor, now)
          : cancel(watch, body.operationId, actor, now)
        if (watch === null) return null
      }
      return {
        id: saved.id, generation: saved.generation, revision, watch: project(watch, actor),
        ...(attempts === undefined ? {} : { attempts, asOf: now }),
      }
    },
    received(saved, sequence, now) {
      const watch = current(saved, now)
      if (watch?.state !== 'waiting') return
      requireWaitingWatch(watch, saved, now)
      if (sequence > watch.baseline_sequence) {
        const received = transition(watch, 'received', now, now, systemActor, sequence)
        if (watchEvidence) watchEvidence.record(saved, received)
      }
    },
    suspended(saved, now) {
      const watch = current(saved, now)
      if (watch?.state === 'waiting') transition(watch, 'interrupted', now)
    },
  }
}
