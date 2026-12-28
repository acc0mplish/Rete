import { verifyFieldRecoveryHistory } from './field-recovery.mjs'
import { fail } from './validation.mjs'

const historyLimit = 20
const validSequence = value => Number.isSafeInteger(value) && value >= 0

function validTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function requireEvidence(condition) {
  if (!condition) fail(503, 'unavailable')
}

export function reconcileFieldReturn(db) {
  db.exec('SAVEPOINT field_return_migration')
  try {
    const existing = db.prepare(`
      SELECT name FROM sqlite_schema WHERE type = 'table'
      AND name IN ('field_return', 'field_return_receipt', 'field_return_access')
    `).all()
    requireEvidence(existing.length === 0 || existing.length === 3)
    db.exec(`
      CREATE TABLE IF NOT EXISTS field_return (
        binding TEXT NOT NULL,
        control_revision INTEGER NOT NULL CHECK (control_revision >= 0),
        control_sequence INTEGER NOT NULL CHECK (control_sequence >= 0),
        id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation >= 0),
        base_sequence INTEGER NOT NULL CHECK (base_sequence >= 0),
        resumed_at TEXT,
        first_sequence INTEGER,
        first_received_at TEXT,
        CHECK ((first_sequence IS NULL AND first_received_at IS NULL) OR
          (first_sequence IS NOT NULL AND first_sequence > base_sequence AND first_received_at IS NOT NULL)),
        CHECK ((binding = '' AND control_revision = 0 AND id = '' AND generation = 0
          AND base_sequence = 0 AND resumed_at IS NULL AND first_sequence IS NULL) OR
          (binding <> '' AND control_revision > 0 AND control_sequence > 0 AND id <> ''
          AND generation > 0 AND resumed_at IS NOT NULL)),
        PRIMARY KEY (binding, control_revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS field_return_receipt (
        binding TEXT NOT NULL,
        control_revision INTEGER NOT NULL CHECK (control_revision > 0),
        base_sequence INTEGER NOT NULL CHECK (base_sequence >= 0),
        sequence INTEGER NOT NULL CHECK (sequence > base_sequence),
        received_at TEXT NOT NULL,
        PRIMARY KEY (binding, control_revision)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS field_return_access (
        actor_hash TEXT NOT NULL,
        id TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation > 0),
        binding TEXT NOT NULL,
        control_revision INTEGER NOT NULL CHECK (control_revision >= 0),
        recorded_at TEXT NOT NULL
      ) STRICT;
    `)
    // The reserved empty binding stores the one-time migration boundary.
    if (existing.length === 0) {
      db.exec(`
        INSERT INTO field_return
          (binding, control_revision, control_sequence, id, generation, base_sequence)
        SELECT '', 0, COALESCE(MAX(sequence), 0), '', 0, 0 FROM report_control_event;
      `)
    }
    readWatermark(db.prepare(watermarkQuery))
    db.exec('RELEASE field_return_migration')
  } catch (error) {
    db.exec('ROLLBACK TO field_return_migration')
    db.exec('RELEASE field_return_migration')
    throw error
  }
}

const watermarkQuery = `
  SELECT control_sequence FROM field_return WHERE binding = '' AND control_revision = 0
`

function readWatermark(query) {
  const watermark = query.get()?.control_sequence
  requireEvidence(validSequence(watermark))
  return watermark
}

export function createFieldReturn(db) {
  const watermark = db.prepare(watermarkQuery)
  const migrationBoundary = readWatermark(watermark)
  const latestControl = db.prepare(`
    SELECT sequence, action, recorded_at FROM report_control_event
    WHERE binding = ? ORDER BY sequence DESC LIMIT 1
  `)
  const find = db.prepare('SELECT * FROM field_return WHERE binding = ? AND control_revision = ?')
  const findReceipt = db.prepare(`
    SELECT base_sequence, sequence, received_at FROM field_return_receipt WHERE binding = ? AND control_revision = ?
  `)
  const insert = db.prepare(`
    INSERT INTO field_return
      (binding, control_revision, control_sequence, id, generation, base_sequence, resumed_at)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `)
  const updateFirst = db.prepare(`
    UPDATE field_return SET first_sequence = ?, first_received_at = ?
    WHERE binding = ? AND control_revision = ? AND first_sequence IS NULL
  `)
  const insertReceipt = db.prepare(`
    INSERT INTO field_return_receipt (binding, control_revision, base_sequence, sequence, received_at)
    VALUES (?, ?, ?, ?, ?)
  `)
  const recentReports = db.prepare(`
    SELECT sequence, received_at FROM report_history
    WHERE binding = ? ORDER BY sequence DESC LIMIT 21
  `)
  const fieldEvents = db.prepare(`
    SELECT sequence, id, generation, action, actor_hash, recorded_at
    FROM field_recovery_event WHERE binding = ? AND report_control_revision = ?
    ORDER BY sequence LIMIT 3
  `)
  const fieldAudits = db.prepare(`
    SELECT id, generation, action, actor_hash, recorded_at
    FROM field_recovery_audit WHERE binding = ? AND report_control_revision = ? AND action <> 'read'
    LIMIT 3
  `)
  const insertAccess = db.prepare(`
    INSERT INTO field_return_access (actor_hash, id, generation, binding, control_revision, recorded_at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const findAccess = db.prepare(`
    SELECT actor_hash, id, generation, binding, control_revision, recorded_at
    FROM field_return_access WHERE rowid = ?
  `)
  const changes = db.prepare('SELECT total_changes() AS count')

  function tracked(saved, round) {
    requireEvidence(readWatermark(watermark) === migrationBoundary)
    const event = latestControl.get(saved.binding)
    const row = find.get(saved.binding, round)
    const receipt = findReceipt.get(saved.binding, round)
    if (!event || event.sequence <= migrationBoundary) {
      requireEvidence(!row && !receipt)
      return null
    }
    requireEvidence(event.action === 'resume' && round >= 2 && validSequence(event.sequence) &&
      validTimestamp(event.recorded_at) && row?.control_sequence === event.sequence &&
      row.resumed_at === event.recorded_at && row.id === saved.id && row.generation === saved.generation &&
      validSequence(saved.sequence) && validSequence(row.base_sequence) && row.base_sequence <= saved.sequence)
    if (row.first_sequence === null) {
      requireEvidence(!receipt && row.first_received_at === null && saved.sequence === row.base_sequence)
    } else {
      requireEvidence(validSequence(row.first_sequence) && row.base_sequence < row.first_sequence &&
        row.first_sequence <= saved.sequence && validTimestamp(row.first_received_at) &&
        receipt?.base_sequence === row.base_sequence && receipt.sequence === row.first_sequence &&
        receipt.received_at === row.first_received_at)
    }
    return row
  }

  function verifyReports(saved, row) {
    const reports = recentReports.all(saved.binding)
    requireEvidence(reports.length <= historyLimit && reports.every(report =>
      validSequence(report.sequence) && report.sequence > 0 && report.sequence <= saved.sequence &&
      validTimestamp(report.received_at)))
    if (saved.received_at === null) {
      requireEvidence(reports.length === 0 && row.first_sequence === null)
      return
    }
    const latest = reports[0]
    requireEvidence(latest?.sequence === saved.sequence && latest.received_at === saved.received_at)
    if (row.first_sequence === null) return

    const firstRetained = reports.findLast(report => report.sequence > row.base_sequence)
    requireEvidence(
      (firstRetained?.sequence === row.first_sequence && firstRetained.received_at === row.first_received_at) ||
      (reports.length === historyLimit && row.first_sequence < reports.at(-1).sequence),
    )
  }

  function verifiedRound(saved, round) {
    const row = tracked(saved, round)
    if (row) verifyReports(saved, row)
    return row
  }

  function projection(saved, round) {
    if (saved.report_suspended) return null
    const row = verifiedRound(saved, round)
    if (!row) return null
    const stopRound = round - 1
    const [request, confirmation] = verifyFieldRecoveryHistory(saved,
      fieldEvents.all(saved.binding, stopRound), fieldAudits.all(saved.binding, stopRound))
    if (!request) return null
    return {
      requestedAt: request.recorded_at,
      confirmedAt: confirmation?.recorded_at ?? null,
      resumedAt: row.resumed_at,
      firstReport: row.first_sequence === null ? null : {
        sequence: row.first_sequence, receivedAt: row.first_received_at,
      },
    }
  }

  return {
    resume(saved, resumedAt) {
      const round = saved.report_control_revision + 1
      const event = latestControl.get(saved.binding)
      requireEvidence(saved.report_suspended && validSequence(round) && round >= 2 &&
        validSequence(saved.sequence) && validTimestamp(resumedAt) && event?.action === 'resume' &&
        validSequence(event.sequence) && event.sequence > migrationBoundary && event.recorded_at === resumedAt)
      const before = changes.get().count
      requireEvidence(insert.run(saved.binding, round, event.sequence, saved.id, saved.generation,
        saved.sequence, resumedAt).changes === 1)
      const row = verifiedRound(saved, round)
      requireEvidence(row?.base_sequence === saved.sequence && row.first_sequence === null &&
        changes.get().count - before === 1)
    },
    beforeReport(saved) {
      verifiedRound(saved, saved.report_control_revision ?? 0)
    },
    report(saved, sequence, receivedAt) {
      const round = saved.report_control_revision ?? 0
      const row = tracked(saved, round)
      if (!row) return
      requireEvidence(!saved.report_suspended && validSequence(sequence) && sequence > saved.sequence &&
        validTimestamp(receivedAt))
      const after = { ...saved, sequence, received_at: receivedAt }
      if (row.first_sequence === null) {
        const before = changes.get().count
        requireEvidence(updateFirst.run(sequence, receivedAt, saved.binding, round).changes === 1)
        requireEvidence(insertReceipt.run(saved.binding, round, row.base_sequence, sequence, receivedAt).changes === 1)
        const first = tracked(after, round)
        requireEvidence(first?.first_sequence === sequence && first.first_received_at === receivedAt &&
          first.base_sequence === row.base_sequence && first.resumed_at === row.resumed_at &&
          changes.get().count - before === 2)
        verifyReports(after, first)
      } else {
        verifyReports(after, row)
      }
    },
    read(saved, actor) {
      const round = saved.report_control_revision ?? 0
      requireEvidence(validSequence(round) && typeof actor === 'string' && /^[0-9a-f]{64}$/.test(actor))
      const result = projection(saved, round)
      const values = [actor, saved.id, saved.generation, saved.binding, round, new Date().toISOString()]
      const before = changes.get().count
      const inserted = insertAccess.run(...values)
      const audit = findAccess.get(inserted.lastInsertRowid)
      requireEvidence(inserted.changes === 1 && audit && changes.get().count - before === 1 &&
        Object.values(audit).every((value, index) => value === values[index]))
      return result
    },
  }
}
