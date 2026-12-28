import { assertRecoveryEvidence } from './recovery-evidence.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

export const reportDelayMs = 180_000

export function reconcileReportRecovery(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_recovery (
      binding TEXT PRIMARY KEY,
      control_revision INTEGER NOT NULL,
      outage_generation TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      previous_at TEXT,
      first_at TEXT,
      confirmed_at TEXT
    ) STRICT;
    DELETE FROM report_recovery
    WHERE NOT EXISTS (
      SELECT 1 FROM assignment AS a
      JOIN site_review_outage AS o ON o.site = a.site
      WHERE a.binding = report_recovery.binding AND o.active = 0
        AND o.generation = report_recovery.outage_generation
    );
  `)
}

export function createReportRecovery(db, outages) {
  const findOutage = db.prepare('SELECT active, generation FROM site_review_outage WHERE site = ?')
  const find = db.prepare(`
    SELECT previous_at AS previousAt, first_at AS firstAt, confirmed_at AS confirmedAt
    FROM report_recovery
    WHERE binding = ? AND control_revision = ? AND outage_generation = ?
      AND sequence = ? AND received_at = ?
  `)
  const save = db.prepare(`
    INSERT INTO report_recovery (
      binding, control_revision, outage_generation, sequence, received_at,
      previous_at, first_at, confirmed_at
    ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET
      control_revision = excluded.control_revision, outage_generation = excluded.outage_generation,
      sequence = excluded.sequence, received_at = excluded.received_at,
      previous_at = excluded.previous_at, first_at = excluded.first_at, confirmed_at = excluded.confirmed_at
  `)
  const findWritten = db.prepare(`
    SELECT binding, control_revision, outage_generation, sequence, received_at,
      previous_at, first_at, confirmed_at
    FROM report_recovery WHERE binding = ?
  `)
  findWritten.setReadBigInts(true)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  const remove = db.prepare('DELETE FROM report_recovery WHERE binding = ?')
  const exists = db.prepare('SELECT 1 FROM report_recovery WHERE binding = ?')

  function eligibleGeneration(saved) {
    const outage = findOutage.get(saved.site)
    if (outage?.active !== 0 || outages.has(saved.site) || saved.report_suspended) return null
    return outage.generation
  }

  function current(saved, generation) {
    const evidence = find.get(saved.binding, saved.report_control_revision ?? 0, generation,
      saved.sequence, saved.received_at)
    if (evidence) assertRecoveryEvidence(evidence, saved.received_at)
    return evidence
  }

  return {
    read(saved, asOf) {
      if (saved.received_at === null || saved.received_at > asOf) return undefined
      const generation = eligibleGeneration(saved)
      if (generation === null) return undefined
      const evidence = current(saved, generation)
      if (evidence?.firstAt) {
        return { phase: evidence.confirmedAt === null ? 'observing' : 'confirmed', ...evidence }
      }
    },
    write(saved, sequence, receivedAt) {
      const generation = eligibleGeneration(saved)
      if (generation === null) return
      const evidence = current(saved, generation)
      let previousAt = null
      let firstAt = null
      let confirmedAt = null
      if (evidence) {
        const gap = Date.parse(receivedAt) - Date.parse(saved.received_at)
        if (gap > reportDelayMs) {
          previousAt = saved.received_at
          firstAt = receivedAt
        } else if (gap >= 0 && evidence.firstAt !== null) {
          previousAt = evidence.previousAt
          firstAt = evidence.firstAt
          confirmedAt = evidence.confirmedAt ?? receivedAt
        }
      }
      const { binding } = saved
      const revision = BigInt(saved.report_control_revision ?? 0)
      const writtenSequence = BigInt(sequence)
      const verify = () => {
        const row = findWritten.get(binding)
        if (!row || row.binding !== binding || row.control_revision !== revision ||
            row.outage_generation !== generation || row.sequence !== writtenSequence ||
            row.received_at !== receivedAt || row.previous_at !== previousAt ||
            row.first_at !== firstAt || row.confirmed_at !== confirmedAt) fail(503, 'unavailable')
      }
      const before = totalChanges.get().count
      const result = save.run(binding, revision, generation, writtenSequence, receivedAt,
        previousAt, firstAt, confirmedAt)
      if (totalChanges.get().count - before !== 1 || result.changes !== 1) fail(503, 'unavailable')
      requireReportWrite(result)
      verify()
      return verify
    },
    remove(binding) {
      remove.run(binding)
      if (exists.get(binding)) throw new Error('Report recovery evidence was not removed')
    },
  }
}
