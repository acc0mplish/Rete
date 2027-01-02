import { readPreflightReport } from './reports.mjs'
import { fail } from './validation.mjs'

const PREFLIGHT_ORIGINS = new Set(['reported', 'legacy', 'restored'])

function isSqliteFailure(error) {
  if (!error || typeof error !== 'object') return false
  if (typeof error.errcode === 'number') return true
  return typeof error.code === 'string' &&
    (error.code.startsWith('ERR_SQLITE') || error.code.startsWith('SQLITE'))
}

function isMissingTable(error) {
  return isSqliteFailure(error) && typeof error.message === 'string' &&
    error.message.includes('no such table')
}

function runEvidence(statement, parameters) {
  try {
    return statement.run(...parameters)
  } catch (error) {
    if (isSqliteFailure(error)) fail(503, 'unavailable')
    throw error
  }
}

function withTransaction(db, operation) {
  if (db.isTransaction) return operation()
  db.exec('BEGIN IMMEDIATE')
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      try { db.exec('ROLLBACK') } catch {}
    }
    throw error
  }
}

function prepareRestore(db) {
  const readByBinding = db.prepare('SELECT * FROM report_watch_evidence WHERE binding = ?')
  const findExact = db.prepare(`
    SELECT 1 FROM report_watch_evidence
    WHERE id = ? AND binding = ? AND generation = ? AND operation_id = ?
      AND sequence = ? AND finished_at = ?
  `)
  const findHistory = db.prepare(`
    SELECT binding, sequence, received_at, os, version, preflight, preflight_origin
    FROM report_history
    WHERE binding = ? AND sequence = ? AND received_at = ?
  `)
  const insert = db.prepare(`
    INSERT INTO report_watch_evidence
      (binding, id, generation, operation_id, sequence, finished_at, os, version, preflight, preflight_origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const clearByBinding = db.prepare('DELETE FROM report_watch_evidence WHERE binding = ?')
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const exactMissing = `
      AND NOT EXISTS (
        SELECT 1 FROM report_watch_evidence AS e
        WHERE e.id = w.id AND e.binding = w.binding AND e.generation = w.generation
          AND e.operation_id = w.operation_id AND e.sequence = w.sequence
          AND e.finished_at = w.finished_at
      )`
  const candidateByBinding = db.prepare(`
    SELECT w.binding, w.id, w.generation, w.operation_id, w.sequence, w.finished_at
    FROM assignment AS a
    JOIN report_watch AS w
      ON w.id = a.id AND w.binding = a.binding AND w.generation = a.generation
    WHERE a.binding = ?
      AND w.state = 'received'${exactMissing}
      AND w.ordinal = (
        SELECT MAX(latest.ordinal)
        FROM report_watch AS latest
        WHERE latest.id = a.id AND latest.binding = a.binding AND latest.generation = a.generation
      )
    LIMIT 1
  `)
  const candidates = db.prepare(`
    SELECT w.binding, w.id, w.generation, w.operation_id, w.sequence, w.finished_at
    FROM assignment AS a
    JOIN report_watch AS w
      ON w.id = a.id AND w.binding = a.binding AND w.generation = a.generation
    WHERE w.state = 'received'${exactMissing}
      AND w.ordinal = (
        SELECT MAX(latest.ordinal)
        FROM report_watch AS latest
        WHERE latest.id = a.id AND latest.binding = a.binding AND latest.generation = a.generation
      )
    ORDER BY w.binding COLLATE BINARY
  `)

  function restore(watch) {
    if (!watch || typeof watch !== 'object') return false
    if (typeof watch.binding !== 'string' || typeof watch.id !== 'string' ||
        !Number.isSafeInteger(watch.generation) || watch.generation < 1 ||
        typeof watch.operation_id !== 'string' ||
        !Number.isSafeInteger(watch.sequence) || watch.sequence < 1 ||
        typeof watch.finished_at !== 'string') return false
    return withTransaction(db, () => {
      // Exact evidence is authoritative, even when it records no preflight or
      // fails validation; only stale evidence for another operation is replaced.
      if (findExact.get(watch.id, watch.binding, watch.generation, watch.operation_id,
        watch.sequence, watch.finished_at)) return false
      const row = findHistory.get(watch.binding, watch.sequence, watch.finished_at)
      if (!row || row.binding !== watch.binding || row.sequence !== watch.sequence ||
          row.received_at !== watch.finished_at || typeof row.os !== 'string' ||
          typeof row.version !== 'string' || !PREFLIGHT_ORIGINS.has(row.preflight_origin) ||
          (row.preflight !== null && typeof row.preflight !== 'string')) return false
      if (row.preflight_origin !== 'reported' || typeof row.preflight !== 'string') return false
      let preflight
      try {
        preflight = readPreflightReport(row.preflight, row.preflight_origin, {
          sequence: row.sequence,
          receivedAt: row.received_at,
          os: row.os,
          version: row.version,
        }, watch.id, watch.generation)
      } catch {
        return false
      }
      const existing = readByBinding.get(watch.binding)
      // Replacing stale evidence requires an exact captured preflight from
      // history; missing or contradictory evidence is never inferred.
      if (existing && preflight === null) return false
      const before = totalChanges.get().count
      if (existing) {
        const cleared = runEvidence(clearByBinding, [watch.binding])
        if (cleared.changes !== 1) fail(503, 'unavailable')
      }
      const inserted = runEvidence(insert, [
        watch.binding, watch.id, watch.generation, watch.operation_id, watch.sequence,
        watch.finished_at, row.os, row.version, row.preflight, row.preflight_origin,
      ])
      if (inserted.changes !== 1 || totalChanges.get().count - before !== (existing ? 2 : 1)) {
        fail(503, 'unavailable')
      }
      const stored = readByBinding.get(watch.binding)
      if (!stored || stored.binding !== watch.binding || stored.id !== watch.id ||
          stored.generation !== watch.generation || stored.operation_id !== watch.operation_id ||
          stored.sequence !== watch.sequence || stored.finished_at !== watch.finished_at ||
          stored.os !== row.os || stored.version !== row.version ||
          stored.preflight !== row.preflight || stored.preflight_origin !== row.preflight_origin) {
        fail(503, 'unavailable')
      }
      return true
    })
  }

  return {
    all: () => candidates.all(),
    restore,
    restoreBinding(binding) {
      if (typeof binding !== 'string') return false
      const watch = candidateByBinding.get(binding)
      return watch ? restore(watch) : false
    },
  }
}

export function createWatchEvidenceRestorer(db) {
  let prepared = false
  let restorer = null
  function get() {
    if (prepared) return restorer
    try {
      restorer = prepareRestore(db)
    } catch (error) {
      if (!isMissingTable(error)) throw error
      restorer = null
    }
    prepared = true
    return restorer
  }
  return {
    restoreBinding(binding) {
      const statements = get()
      return statements ? statements.restoreBinding(binding) : false
    },
  }
}

export function reconcileWatchEvidence(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch_evidence (
      binding TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      operation_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      finished_at TEXT NOT NULL,
      os TEXT NOT NULL,
      version TEXT NOT NULL,
      preflight TEXT NOT NULL,
      preflight_origin TEXT NOT NULL CHECK (preflight_origin IN ('reported', 'legacy', 'restored'))
    ) STRICT;
    CREATE TRIGGER IF NOT EXISTS report_watch_evidence_rebind
    AFTER UPDATE OF binding, site, generation ON assignment
    WHEN OLD.binding <> NEW.binding OR OLD.site <> NEW.site OR OLD.generation <> NEW.generation
    BEGIN
      DELETE FROM report_watch_evidence WHERE binding IN (OLD.binding, NEW.binding);
    END;
    CREATE TRIGGER IF NOT EXISTS report_watch_evidence_delete
    AFTER DELETE ON assignment
    BEGIN
      DELETE FROM report_watch_evidence WHERE binding = OLD.binding;
    END;
  `)
  const restorer = prepareRestore(db)
  const seen = new Set()
  for (const watch of restorer.all()) {
    if (seen.has(watch.binding)) continue
    seen.add(watch.binding)
    restorer.restore(watch)
  }
}

export function createWatchEvidence(db) {
  const readByBinding = db.prepare('SELECT * FROM report_watch_evidence WHERE binding = ?')
  const insert = db.prepare(`
    INSERT INTO report_watch_evidence
      (binding, id, generation, operation_id, sequence, finished_at, os, version, preflight, preflight_origin)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `)
  const clearByBinding = db.prepare('DELETE FROM report_watch_evidence WHERE binding = ?')
  const findHistory = db.prepare(`
    SELECT binding, sequence, received_at, os, version, preflight, preflight_origin
    FROM report_history
    WHERE binding = ? AND sequence = ? AND received_at = ?
  `)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  function validate(stored) {
    return readPreflightReport(stored.preflight, stored.preflight_origin, {
      sequence: stored.sequence,
      receivedAt: stored.finished_at,
      os: stored.os,
      version: stored.version,
    }, stored.id, stored.generation)
  }

  function matches(stored, saved, watch) {
    return stored.id === saved.id && stored.generation === saved.generation &&
      stored.operation_id === watch.operationId && stored.sequence === watch.sequence &&
      stored.finished_at === watch.finishedAt
  }

  return {
    record(saved, watch) {
      if (!watch || watch.state !== 'received' || watch.finished_at === null ||
          !Number.isSafeInteger(watch.sequence) || watch.sequence < 1) fail(503, 'unavailable')
      const row = findHistory.get(saved.binding, watch.sequence, watch.finished_at)
      if (!row || row.sequence !== watch.sequence || row.received_at !== watch.finished_at ||
          typeof row.preflight !== 'string' || row.preflight_origin !== 'reported') {
        fail(503, 'unavailable')
      }
      readPreflightReport(row.preflight, row.preflight_origin, {
        sequence: row.sequence, receivedAt: row.received_at, os: row.os, version: row.version,
      }, saved.id, saved.generation)
      const existing = readByBinding.get(saved.binding)
      if (existing && existing.operation_id === watch.operation_id) {
        if (!matches(existing, saved, {
          operationId: watch.operation_id, sequence: watch.sequence, finishedAt: watch.finished_at,
        })) fail(503, 'unavailable')
        validate(existing)
        return
      }
      const before = totalChanges.get().count
      if (existing) {
        const cleared = runEvidence(clearByBinding, [saved.binding])
        if (cleared.changes !== 1) fail(503, 'unavailable')
      }
      const inserted = runEvidence(insert, [
        saved.binding, saved.id, saved.generation, watch.operation_id, watch.sequence,
        watch.finished_at, row.os, row.version, row.preflight, row.preflight_origin,
      ])
      if (inserted.changes !== 1 || totalChanges.get().count - before !== (existing ? 2 : 1)) {
        fail(503, 'unavailable')
      }
      const stored = readByBinding.get(saved.binding)
      if (!stored || stored.binding !== saved.binding || stored.id !== saved.id ||
          stored.generation !== saved.generation || stored.operation_id !== watch.operation_id ||
          stored.sequence !== watch.sequence || stored.finished_at !== watch.finished_at ||
          stored.os !== row.os || stored.version !== row.version ||
          stored.preflight !== row.preflight || stored.preflight_origin !== row.preflight_origin) {
        fail(503, 'unavailable')
      }
      validate(stored)
    },
    clear(binding) {
      const existing = readByBinding.get(binding)
      const before = totalChanges.get().count
      const cleared = runEvidence(clearByBinding, [binding])
      const expected = existing ? 1 : 0
      if (cleared.changes !== expected || totalChanges.get().count - before !== expected) {
        fail(503, 'unavailable')
      }
      if (readByBinding.get(binding)) fail(503, 'unavailable')
    },
    read(saved, watch) {
      if (!watch || watch.state !== 'received' || watch.sequence === null ||
          watch.finishedAt === null) return null
      const stored = readByBinding.get(saved.binding)
      if (stored && matches(stored, saved, watch)) {
        const preflight = validate(stored)
        if (stored.preflight_origin !== 'reported') return null
        return {
          operationId: stored.operation_id,
          sequence: stored.sequence,
          finishedAt: stored.finished_at,
          preflight,
        }
      }
      // The matching snapshot may be unavailable, for example for a received
      // watch predating snapshots or after a failed restore. Only the retained
      // history row at this watch's exact binding, sequence, and finish time
      // may stand in, even after a later report advances the current sequence.
      // Reject a future watch sequence or a same-sequence timestamp conflict,
      // and never substitute the latest report; only a validated reported row
      // may expose evidence.
      const laterReport = saved.sequence > watch.sequence
      const sameReport = saved.sequence === watch.sequence &&
        saved.received_at === watch.finishedAt
      if (!laterReport && !sameReport) return null
      const row = findHistory.get(saved.binding, watch.sequence, watch.finishedAt)
      if (!row || row.binding !== saved.binding || row.sequence !== watch.sequence ||
          row.received_at !== watch.finishedAt) return null
      if (row.preflight_origin !== 'reported') {
        if (row.preflight_origin === 'legacy' || row.preflight_origin === 'restored') {
          readPreflightReport(row.preflight, row.preflight_origin, {
            sequence: row.sequence, receivedAt: row.received_at, os: row.os, version: row.version,
          }, saved.id, saved.generation)
        }
        return null
      }
      if (typeof row.preflight !== 'string') return null
      return {
        operationId: watch.operationId,
        sequence: watch.sequence,
        finishedAt: watch.finishedAt,
        preflight: readPreflightReport(row.preflight, row.preflight_origin, {
          sequence: row.sequence, receivedAt: row.received_at, os: row.os, version: row.version,
        }, saved.id, saved.generation),
      }
    },
  }
}
