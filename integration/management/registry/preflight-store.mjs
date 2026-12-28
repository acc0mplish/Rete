import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

export function reconcilePreflight(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_preflight (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      preflight TEXT NOT NULL
    ) STRICT;
    DELETE FROM report_preflight
    WHERE NOT EXISTS (
      SELECT 1 FROM assignment AS a
      JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
      WHERE a.binding = report_preflight.binding AND i.sequence = report_preflight.sequence
        AND i.active = 1 AND i.received_at IS NOT NULL
    );
  `)
}

export function createPreflightStore(db) {
  const find = db.prepare(`
    SELECT p.preflight, i.received_at AS receivedAt
    FROM assignment AS a
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation
    JOIN report_preflight AS p ON p.binding = a.binding AND p.sequence = i.sequence
    WHERE a.id = ? AND a.site = ? AND a.generation = ? AND i.sequence = ?
      AND i.active = 1 AND i.received_at IS NOT NULL
  `)
  const save = db.prepare(`
    INSERT INTO report_preflight (binding, sequence, preflight) VALUES (?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence, preflight = excluded.preflight
  `)
  const remove = db.prepare('DELETE FROM report_preflight WHERE binding = ?')
  const findBindings = db.prepare(`
    SELECT p.binding, CAST(p.sequence AS TEXT) AS sequence, p.preflight
    FROM json_each(?) AS target JOIN report_preflight AS p ON p.binding = target.value
  `)
  const findCurrent = db.prepare(`
    SELECT CAST(sequence AS TEXT) AS sequence, preflight FROM report_preflight WHERE binding = ?
  `)
  const findLatest = db.prepare(`
    SELECT CAST(h.sequence AS TEXT) AS sequence, h.received_at, h.os, h.version,
      h.preflight_origin, h.preflight
    FROM report_history AS h WHERE h.binding = ?
    ORDER BY h.sequence DESC LIMIT 1
  `)

  return {
    readBindings(bindings) {
      return new Map(findBindings.all(JSON.stringify(bindings)).map(row => [row.binding, row]))
    },
    read(id, site, generation, sequence) {
      const snapshot = find.get(id, site, generation, sequence)
      if (snapshot) return { ...JSON.parse(snapshot.preflight), receivedAt: snapshot.receivedAt }
    },
    write(binding, sequence, preflight) {
      if (preflight === undefined) remove.run(binding)
      else requireReportWrite(save.run(binding, sequence, JSON.stringify(preflight)))
    },
    verify(binding, sequence, receivedAt, os, version, preflight) {
      const expectedSequence = String(sequence)
      const expectedPreflight = JSON.stringify(preflight ?? null)
      const current = findCurrent.get(binding)
      if (preflight === undefined ? current !== undefined :
        !current || current.sequence !== expectedSequence || current.preflight !== expectedPreflight) {
        fail(503, 'unavailable')
      }
      const latest = findLatest.get(binding)
      if (!latest || latest.sequence !== expectedSequence || latest.received_at !== receivedAt ||
          latest.os !== os || latest.version !== version || latest.preflight_origin !== 'reported' ||
          latest.preflight !== expectedPreflight) {
        fail(503, 'unavailable')
      }
    },
  }
}
