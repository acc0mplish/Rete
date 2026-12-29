export function createPatchOperationJournal(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS fixture_patch_attempt (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      target TEXT NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('applying', 'unknown', 'failed', 'compliant')),
      detail TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS fixture_patch_target ON fixture_patch_attempt(target, id);
    CREATE TABLE IF NOT EXISTS fixture_patch_report (
      installation TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      observed_at INTEGER NOT NULL,
      digest TEXT NOT NULL
    ) STRICT;
  `)
  const latest = db.prepare('SELECT * FROM fixture_patch_attempt WHERE target = ? ORDER BY id DESC LIMIT 1')
  const insert = db.prepare("INSERT INTO fixture_patch_attempt(target, state, detail) VALUES (?, 'applying', ?)")
  const finish = db.prepare("UPDATE fixture_patch_attempt SET state = ?, detail = ? WHERE id = ? AND state = 'applying'")
  const read = db.prepare('SELECT * FROM fixture_patch_attempt WHERE id = ? AND target = ?')
  const getReport = db.prepare('SELECT * FROM fixture_patch_report WHERE installation = ?')
  const saveReport = db.prepare(`
    INSERT INTO fixture_patch_report VALUES (?, ?, ?, ?)
    ON CONFLICT(installation) DO UPDATE SET
      sequence = excluded.sequence, observed_at = excluded.observed_at, digest = excluded.digest
  `)

  function transaction(write) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = write()
      db.exec('COMMIT')
      return result
    } catch (error) {
      db.exec('ROLLBACK')
      throw error
    }
  }

  function acceptReport(installation, { sequence, observedAt, digest }, requireNew = false) {
    const previous = getReport.get(installation)
    if (previous && sequence <= previous.sequence) {
      return !requireNew && sequence === previous.sequence && observedAt === previous.observed_at && digest === previous.digest
    }
    if (previous && observedAt <= previous.observed_at) return false
    saveReport.run(installation, sequence, observedAt, digest)
    return true
  }

  // A mixed pair of maxima is a fence, never a reusable report digest.
  function spendReport(installation, report) {
    const previous = getReport.get(installation)
    if (!previous || (report.sequence > previous.sequence && report.observedAt > previous.observed_at)) {
      saveReport.run(installation, report.sequence, report.observedAt, report.digest)
    } else if (report.sequence > previous.sequence || report.observedAt > previous.observed_at) {
      saveReport.run(installation, Math.max(previous.sequence, report.sequence),
        Math.max(previous.observed_at, report.observedAt), '')
    }
  }

  const decode = row => row && {
    ...JSON.parse(row.detail),
    attemptId: row.id,
    status: row.state === 'applying' ? 'unknown' : row.state,
    inProgress: row.state === 'applying',
  }

  return {
    transaction,
    acceptReport,
    spendReport,
    latest: target => decode(latest.get(target)),
    read: (id, target) => decode(read.get(id, target)),
    begin: (target, detail) => insert.run(target, JSON.stringify(detail)).lastInsertRowid,
    finish(id, status, detail) {
      if (finish.run(status, JSON.stringify(detail), id).changes !== 1) {
        throw new Error('patch-attempt-not-pending')
      }
    },
  }
}
