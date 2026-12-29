import { createHash } from 'node:crypto'
import { auditConflict, initialAuditHead } from './registry/device-audit-checkpoint.mjs'
import { fail } from './registry/validation.mjs'

// Only the still-retained part of the witnessed prefix is covered.
function receiptDigest(snapshot, first, next) {
  const hash = createHash('sha256')
  for (let sequence = first; sequence < next; sequence++) {
    const row = snapshot.rows[sequence - snapshot.anchor.next]
    if (row?.sequence !== sequence) auditConflict()
    hash.update(JSON.stringify([sequence, row.receivedAt]))
  }
  return hash.digest('hex')
}

export function prepareExpiryEvidence(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS main.device_audit_receipts (
      organization TEXT NOT NULL, id TEXT NOT NULL, generation INTEGER NOT NULL,
      first INTEGER NOT NULL CHECK (first >= 1), next INTEGER NOT NULL CHECK (next > first),
      digest TEXT NOT NULL CHECK (length(digest) = 64 AND digest NOT GLOB '*[^0-9a-f]*'),
      PRIMARY KEY (organization, id, generation, first, next)
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS main.device_audit_receipts_no_update
    BEFORE UPDATE ON device_audit_receipts
    BEGIN SELECT RAISE(ABORT, 'receipt evidence is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS main.device_audit_receipts_no_delete
    BEFORE DELETE ON device_audit_receipts
    BEGIN SELECT RAISE(ABORT, 'receipt evidence is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS main.device_audit_receipts_no_replace
    BEFORE INSERT ON device_audit_receipts WHEN EXISTS (
      SELECT 1 FROM device_audit_receipts
      WHERE organization = NEW.organization AND id = NEW.id AND generation = NEW.generation
        AND first = NEW.first AND next = NEW.next
    )
    BEGIN SELECT RAISE(ABORT, 'receipt evidence is immutable'); END;
    CREATE TABLE IF NOT EXISTS main.device_audit_expiry_evidence (
      organization TEXT NOT NULL,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL CHECK (generation >= 1),
      next INTEGER NOT NULL CHECK (next > 1),
      head TEXT NOT NULL CHECK (length(head) = 64 AND head NOT GLOB '*[^0-9a-f]*'),
      confirmed INTEGER NOT NULL CHECK (confirmed IN (0, 1)),
      PRIMARY KEY (organization, id, generation, next, confirmed)
    ) STRICT, WITHOUT ROWID;
    CREATE TRIGGER IF NOT EXISTS main.device_audit_expiry_no_update
    BEFORE UPDATE ON device_audit_expiry_evidence
    BEGIN SELECT RAISE(ABORT, 'expiry evidence is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS main.device_audit_expiry_no_delete
    BEFORE DELETE ON device_audit_expiry_evidence
    BEGIN SELECT RAISE(ABORT, 'expiry evidence is immutable'); END;
    CREATE TRIGGER IF NOT EXISTS main.device_audit_expiry_progress
    BEFORE INSERT ON device_audit_expiry_evidence
    WHEN EXISTS (
      SELECT 1 FROM device_audit_expiry_evidence
      WHERE organization = NEW.organization AND id = NEW.id AND generation = NEW.generation
        AND (next > NEW.next OR (next = NEW.next AND confirmed >= NEW.confirmed))
    ) OR (NEW.confirmed = 1 AND NOT EXISTS (
      SELECT 1 FROM device_audit_expiry_evidence
      WHERE organization = NEW.organization AND id = NEW.id AND generation = NEW.generation
        AND next = NEW.next AND head = NEW.head AND confirmed = 0
    )) OR (NEW.confirmed = 0 AND (
      SELECT confirmed FROM device_audit_expiry_evidence
      WHERE organization = NEW.organization AND id = NEW.id AND generation = NEW.generation
      ORDER BY next DESC, confirmed DESC LIMIT 1
    ) = 0)
    BEGIN SELECT RAISE(ABORT, 'expiry evidence must advance'); END;
  `)
  const latest = db.prepare(`
    SELECT next, head, confirmed FROM main.device_audit_expiry_evidence
    WHERE organization = $organization AND id = $id AND generation = $generation
    ORDER BY next DESC, confirmed DESC LIMIT 1
  `)
  const insert = db.prepare(`
    INSERT INTO main.device_audit_expiry_evidence
      (organization, id, generation, next, head, confirmed)
    VALUES ($organization, $id, $generation, $next, $head, $confirmed)
  `)
  const changes = db.prepare('SELECT total_changes() AS count')
  const receipt = db.prepare(`
    SELECT digest FROM main.device_audit_receipts
    WHERE organization = $organization AND id = $id AND generation = $generation
      AND first = $first AND next = $next
  `)
  const saveReceipt = db.prepare(`
    INSERT INTO main.device_audit_receipts (organization, id, generation, first, next, digest)
    VALUES ($organization, $id, $generation, $first, $next, $digest)
  `)

  function append(key, anchor, confirmed) {
    const before = changes.get().count
    const result = insert.run({ ...key, ...anchor, confirmed })
    const saved = latest.get(key)
    if (result.changes !== 1 || changes.get().count - before !== 1 ||
        saved?.confirmed !== confirmed || saved.next !== anchor.next || saved.head !== anchor.head) {
      fail(503, 'unavailable')
    }
  }

  return {
    verify(key, snapshot, checkpoint) {
      const { anchor } = snapshot
      const saved = latest.get(key)
      if (saved?.confirmed === 0) fail(503, 'unavailable')
      const expected = saved ?? { next: 1, head: initialAuditHead }
      if (expected.next > checkpoint.next ||
          anchor.next !== expected.next || anchor.head !== expected.head) auditConflict()
      const first = anchor.next
      const { next } = checkpoint
      if (first < next && receipt.get({ ...key, first, next })?.digest !==
          receiptDigest(snapshot, first, next)) auditConflict()
    },
    bind(key, snapshot, first, next) {
      if (first === next) return
      const range = { ...key, first, next }
      const digest = receiptDigest(snapshot, first, next)
      const before = changes.get().count
      if (saveReceipt.run({ ...range, digest }).changes !== 1 ||
          changes.get().count - before !== 1 || receipt.get(range)?.digest !== digest) {
        fail(503, 'unavailable')
      }
    },
    stage(key, anchor) { append(key, anchor, 0) },
    confirm(key, anchor) { append(key, anchor, 1) },
  }
}
