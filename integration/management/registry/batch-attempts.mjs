import { fail } from './validation.mjs'

export function prepareBatchAttemptIntegrity(db) {
  const attempts = db.prepare(`
    SELECT attempt, state FROM report_lease WHERE operation_id = ? ORDER BY attempt
  `)
  const terminalAudits = db.prepare(`
    SELECT CASE WHEN audit.attempt BETWEEN 1 AND 3 THEN audit.attempt END AS attempt, audit.state
    FROM report_lease_audit AS audit
    JOIN (
      SELECT MAX(ordinal) AS ordinal FROM report_lease_audit
      WHERE operation_id = ?
      GROUP BY attempt
    ) AS terminal ON terminal.ordinal = audit.ordinal
    ORDER BY audit.attempt
    LIMIT 4
  `)

  return watchId => {
    const rows = attempts.all(watchId)
    const audited = terminalAudits.all(watchId)
    if (rows.length !== audited.length || rows.some((row, index) =>
      row.attempt !== audited[index].attempt || row.state !== audited[index].state)) {
      fail(503, 'unavailable')
    }
  }
}
