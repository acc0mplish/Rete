import { hasDuplicateJsonKeys } from './validation.mjs'

function plainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function unavailable() {
  return new Error('update-recovery-journal-unavailable')
}

export function decodeUpdateRecoveryRow(row, attemptId, targetId, validate) {
  if (!plainObject(row) || typeof row.handoff !== 'string' ||
      (row.report !== null && typeof row.report !== 'string')) throw unavailable()
  let handoff
  let report
  try {
    if (hasDuplicateJsonKeys(row.handoff) ||
        (row.report !== null && hasDuplicateJsonKeys(row.report))) throw unavailable()
    handoff = JSON.parse(row.handoff)
    report = row.report === null ? null : JSON.parse(row.report)
  } catch {
    throw unavailable()
  }
  if (!plainObject(handoff) || (row.report !== null && !plainObject(report)) ||
      handoff.attemptId !== attemptId || handoff.targetId !== targetId ||
      report !== null && (report.attemptId !== attemptId || report.targetId !== targetId) ||
      !validate(handoff, report)) {
    throw unavailable()
  }
  return { handoff, report }
}

export function openUpdateRecoveryJournal(db, authorized, validate) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.synthetic_update_recovery (
      attempt_id TEXT NOT NULL REFERENCES synthetic_update_attempt(id),
      target_id TEXT NOT NULL,
      handoff TEXT NOT NULL,
      report TEXT,
      PRIMARY KEY (attempt_id, target_id)
    ) STRICT
  `)
  const read = db.prepare(`SELECT handoff, report FROM main.synthetic_update_recovery
    WHERE attempt_id = ? AND target_id = ?`)
  const insert = db.prepare(`INSERT INTO main.synthetic_update_recovery VALUES (?, ?, ?, NULL)
    ON CONFLICT (attempt_id, target_id) DO NOTHING`)
  const finish = db.prepare(`UPDATE main.synthetic_update_recovery SET report = ?
    WHERE attempt_id = ? AND target_id = ? AND handoff = ? AND report IS NULL`)

  function transaction(action) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = action()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }
  function decode(row, attemptId, targetId) {
    return decodeUpdateRecoveryRow(row, attemptId, targetId, validate)
  }
  function get(attemptId, targetId) {
    const row = read.get(attemptId, targetId)
    return row === undefined ? undefined : decode(row, attemptId, targetId)
  }
  return {
    get,
    start(handoff) {
      return transaction(() => {
        if (!plainObject(handoff)) return false
        const { attemptId, targetId } = handoff
        if (!validate(handoff, null) || !authorized(handoff, handoff.startedAt) ||
            read.get(attemptId, targetId)) return false
        const encoded = JSON.stringify(handoff)
        if (insert.run(attemptId, targetId, encoded).changes !== 1 ||
            read.get(attemptId, targetId)?.handoff !== encoded ||
            read.get(attemptId, targetId)?.report !== null || !authorized(handoff, handoff.startedAt)) {
          throw unavailable()
        }
        return true
      })
    },
    complete(handoff, report, now) {
      return transaction(() => {
        if (!plainObject(handoff) || !plainObject(report) || !validate(handoff, report) ||
            !authorized(handoff, now)) return false
        const { attemptId, targetId } = handoff
        const encoded = JSON.stringify(report)
        const scope = JSON.stringify(handoff)
        if (finish.run(encoded, attemptId, targetId, scope).changes !== 1) return false
        const saved = read.get(attemptId, targetId)
        if (!saved || saved.report !== encoded || saved.handoff !== scope ||
            !authorized(handoff, now)) throw unavailable()
        decode(saved, attemptId, targetId)
        return true
      })
    },
  }
}
