export function openUpdateRecoveryJournal(db, authorized) {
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
  function get(attemptId, targetId) {
    const row = read.get(attemptId, targetId)
    return row && { handoff: JSON.parse(row.handoff), report: JSON.parse(row.report) }
  }
  return {
    get,
    start(handoff) {
      return transaction(() => {
        const { attemptId, targetId } = handoff
        if (!authorized(handoff, handoff.startedAt) || read.get(attemptId, targetId)) return false
        const encoded = JSON.stringify(handoff)
        if (insert.run(attemptId, targetId, encoded).changes !== 1 ||
            read.get(attemptId, targetId)?.handoff !== encoded ||
            read.get(attemptId, targetId)?.report !== null || !authorized(handoff, handoff.startedAt)) {
          throw new Error('update-recovery-journal-unavailable')
        }
        return true
      })
    },
    complete(handoff, report, now) {
      return transaction(() => {
        const { attemptId, targetId } = handoff
        if (!authorized(handoff, now)) return false
        const encoded = JSON.stringify(report)
        const scope = JSON.stringify(handoff)
        if (finish.run(encoded, attemptId, targetId, scope).changes !== 1) return false
        const saved = read.get(attemptId, targetId)
        if (saved?.report !== encoded || saved?.handoff !== scope || !authorized(handoff, now)) {
          throw new Error('update-recovery-journal-unavailable')
        }
        return true
      })
    },
  }
}
