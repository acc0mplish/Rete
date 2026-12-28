import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

const EXPIRY_WINDOW_MS = 30 * 86400000

function isUtcTimestamp(value) {
  if (typeof value !== 'string' || value.length !== 24) return false
  const time = Date.parse(value)
  return Number.isFinite(time) && new Date(time).toISOString() === value
}

function readCertificate(saved, certificate, asOf) {
  if (!certificate) return null
  const { sequence, received_at: receivedAt, expires_at: expiresAt } = certificate
  if (!Number.isSafeInteger(saved.sequence) || saved.sequence <= 0 ||
      sequence !== String(saved.sequence) || receivedAt !== saved.received_at ||
      !isUtcTimestamp(receivedAt) || !isUtcTimestamp(expiresAt)) {
    fail(503, 'unavailable')
  }
  return { receivedAt, expiresAt, asOf }
}

function certificateState(certificate, asOfTime) {
  if (!certificate) return 'missing'
  if (asOfTime < Date.parse(certificate.receivedAt)) return 'unknown'
  const remaining = Date.parse(certificate.expiresAt) - asOfTime
  if (remaining <= 0) return 'expired'
  return remaining <= EXPIRY_WINDOW_MS ? 'soon' : 'later'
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
  const columns = 'binding, CAST(sequence AS TEXT) AS sequence, received_at, expires_at'
  const find = db.prepare(`SELECT ${columns} FROM report_certificate WHERE binding = ?`)
  const findMany = db.prepare(`
    SELECT ${columns} FROM report_certificate WHERE binding IN (SELECT value FROM json_each(?))
  `)
  const save = db.prepare(`
    INSERT INTO report_certificate (binding, sequence, received_at, expires_at) VALUES (?, ?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET sequence = excluded.sequence,
      received_at = excluded.received_at, expires_at = excluded.expires_at
  `)
  const remove = db.prepare('DELETE FROM report_certificate WHERE binding = ?')

  return {
    read(saved, asOf) {
      return readCertificate(saved, find.get(saved.binding), asOf)
    },
    matching(candidates, condition, asOf) {
      const matching = new Map()
      if (candidates.length === 0) return matching
      const bindings = candidates.map(saved => saved.binding)
      const certificates = new Map(findMany.all(JSON.stringify(bindings)).map(row => [row.binding, row]))
      const asOfTime = Date.parse(asOf)

      for (const saved of candidates) {
        const certificate = readCertificate(saved, certificates.get(saved.binding), asOf)
        if (certificateState(certificate, asOfTime) === condition) {
          matching.set(saved.id, [saved.binding, saved.sequence, certificate?.expiresAt ?? null])
        }
      }
      return matching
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
