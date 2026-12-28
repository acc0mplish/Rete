import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

export function reconcileReportCertificates(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_certificate (
      binding TEXT PRIMARY KEY,
      sequence INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      expires_at TEXT NOT NULL
    ) STRICT;
    DELETE FROM report_certificate
    WHERE NOT EXISTS (SELECT 1 FROM assignment WHERE binding = report_certificate.binding);
  `)
}

export function createReportCertificates(db) {
  const find = db.prepare('SELECT sequence, received_at, expires_at FROM report_certificate WHERE binding = ?')
  const save = db.prepare(`
    INSERT INTO report_certificate (binding, sequence, received_at, expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence,
      received_at = excluded.received_at, expires_at = excluded.expires_at
  `)
  const remove = db.prepare('DELETE FROM report_certificate WHERE binding = ?')

  return {
    read(saved, asOf) {
      const certificate = find.get(saved.binding)
      if (!certificate) return null
      const { sequence, received_at: receivedAt, expires_at: expiresAt } = certificate
      if (sequence !== saved.sequence || receivedAt !== saved.received_at ||
          !isUtcTimestamp(receivedAt) || !isUtcTimestamp(expiresAt)) {
        fail(503, 'unavailable')
      }
      return { receivedAt, expiresAt, asOf }
    },
    write(binding, sequence, receivedAt, expiresAt) {
      if (expiresAt === undefined) {
        remove.run(binding)
        if (find.get(binding)) fail(503, 'unavailable')
        return
      }
      if (!isUtcTimestamp(expiresAt)) fail(503, 'unavailable')
      requireReportWrite(save.run(binding, sequence, receivedAt, expiresAt))
    },
  }
}
