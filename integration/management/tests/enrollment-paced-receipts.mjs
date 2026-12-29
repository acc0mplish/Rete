import { DatabaseSync } from 'node:sqlite'
import { enrollmentFixture, operator } from '../enrollment-fleet-fixture.mjs'

export function requireEvidence(condition, stage) {
  if (!condition) throw new Error(stage)
}

export function insideWallWindow(timestamp, before, after) {
  const time = Date.parse(timestamp)
  return Number.isFinite(time) && before <= time && time <= after
}

export function verifiedReceipt(receipt, persisted, entry, before, after, deadline) {
  return !!receipt && !!persisted &&
    receipt.generation === entry.device.generation && receipt.sequence === entry.report.sequence &&
    persisted.generation === receipt.generation && persisted.sequence === receipt.sequence &&
    persisted.receivedAt === receipt.receivedAt &&
    insideWallWindow(receipt.receivedAt, before, Math.min(after, deadline))
}

export function openReadOnly(t, path) {
  const db = new DatabaseSync(path, { readOnly: true })
  t.after(() => db.close())
  return db
}

// Only explicit test fixture configuration can populate this installation DB.
export function approvedRegistrationFixture(t) {
  const installation = enrollmentFixture(t, 0)
  const db = openReadOnly(t, installation.db)
  const active = db.prepare(`
    SELECT o.id AS organizationId, a.id, a.site AS siteId, i.generation, i.fingerprint
    FROM assignment AS a JOIN installation AS i ON a.id = i.id AND a.generation = i.generation
    CROSS JOIN organization AS o WHERE a.id = ? AND i.active = 1
  `)
  const receipt = db.prepare(`
    SELECT r.generation, r.sequence, r.received_at AS receivedAt
    FROM assignment AS a JOIN first_receipt AS r ON a.binding = r.binding
    WHERE a.id = ?
  `)
  const installations = db.prepare('SELECT count(*) AS n FROM installation')
  const receipts = db.prepare('SELECT count(*) AS n FROM first_receipt')
  let registry = installation.registry
  let approved = new Map()
  return {
    configure(entries) {
      registry = installation.open([], entries)
      approved = new Map(entries.map(entry => [entry.asset.id, entry.registration]))
    },
    read(id) {
      const row = active.get(id)
      const policy = approved.get(id)
      return row && policy && { ...row, revision: policy.revision, spkiSha256: policy.spkiSha256 }
    },
    registry: () => registry,
    installations: () => installations.get().n,
    receipts: () => receipts.get().n,
    async verify(attempt, entry, deadline) {
      const before = Date.now()
      const result = await attempt.reconcile()
      const after = Date.now()
      const id = entry.asset.id
      const persisted = receipt.get(id)
      const view = registry.detail(operator, id, false, false, false, false, false, false, true)
        .device.firstReceipt
      requireEvidence(result.state === 'completed' && result.consumed &&
        verifiedReceipt(result.firstReceipt, persisted, entry, before, after, deadline) &&
        verifiedReceipt(view, persisted, entry, before, after, deadline), 'first-receipt')
    },
  }
}
