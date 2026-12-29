import { supportRevision } from './support-lifecycle.mjs'
import { requireSupportWrite, supportTransaction } from './support-receipts.mjs'
import { fail } from './validation.mjs'

const actions = {
  pending: 'consent-requested',
  approved: 'consent-approved',
  denied: 'consent-denied',
  consumed: 'consent-consumed',
}

export function createAssignmentTimeline(db) {
  supportTransaction(db, () => db.exec(`
    CREATE TABLE IF NOT EXISTS support_assignment_event (
      sequence INTEGER PRIMARY KEY,
      claim_id TEXT NOT NULL REFERENCES support_assignment_claim(id),
      queue_revision INTEGER NOT NULL,
      action TEXT NOT NULL CHECK (action IN
        ('consent-requested','consent-approved','consent-denied','consent-consumed')),
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS support_assignment_event_claim ON support_assignment_event(claim_id, sequence);
  `))
  const rows = db.prepare('SELECT * FROM support_queue WHERE site = ?')
  const events = db.prepare(`
    SELECT e.action, e.recorded_at AS at, e.queue_revision AS revision, e.sequence, c.pin
    FROM support_assignment_event e JOIN support_assignment_claim c ON c.id = e.claim_id
    WHERE c.binding = ? ORDER BY e.sequence
  `)

  // Installed only inside the managed consent operation's writer transaction.
  // #82's proof savepoint rolls back both writes if either write fails.
  function capture(pin) {
    const claim = db.prepare('SELECT quote(?) AS id').get(pin.id).id
    const at = new Date().toISOString()
    const install = (name, operation) => db.exec(`
      CREATE TEMP TRIGGER ${name} AFTER ${operation} ON main.support_consent
      WHEN NEW.generation = 1
        AND json_extract(NEW.request, '$.binding.sessionId') = ${claim}
      BEGIN
        INSERT INTO support_assignment_event (claim_id, queue_revision, action, recorded_at)
        SELECT c.id, q.revision, CASE NEW.state
          ${Object.entries(actions).map(([state, action]) => `WHEN '${state}' THEN '${action}'`).join(' ')}
        END, '${at}'
        FROM support_assignment_claim c JOIN support_queue q ON q.binding = c.binding
        WHERE c.id = json_extract(NEW.request, '$.binding.sessionId') AND c.stopped = 0;
        SELECT CASE WHEN changes() <> 1 OR NOT EXISTS (
          SELECT 1 FROM support_assignment_event WHERE sequence = last_insert_rowid()
            AND claim_id = json_extract(NEW.request, '$.binding.sessionId')
        ) THEN RAISE(ABORT, 'support timeline write failed') END;
      END;
    `)
    install('support_assignment_request', 'INSERT')
    install('support_assignment_decision', 'UPDATE OF state')
    return () => db.exec(`
      DROP TRIGGER temp.support_assignment_request;
      DROP TRIGGER temp.support_assignment_decision;
    `)
  }

  function project(review, operator) {
    const scoped = new Map(rows.all(review.site).map(row => [supportRevision(row), row]))
    return {
      ...review,
      items: review.items.map(item => {
        const row = scoped.get(item.revision)
        if (!row) fail(503, 'unavailable')
        const latestClaim = item.events.findLastIndex(event => event.action === 'claim') + 1
        const consent = events.all(row.binding).filter(event => {
          if (!operator) return true
          if (!item.assignedToYou || item.historical) return false
          const pin = JSON.parse(event.pin)
          return pin.claim === latestClaim && pin.operator === operator
        })
        const receipts = item.events.map((event, index) => ({ ...event, revision: index + 1, sequence: 0 }))
        const ordered = [...receipts, ...consent].sort((left, right) =>
          (left.at < right.at ? -1 : left.at > right.at ? 1 : 0) ||
          left.revision - right.revision || left.sequence - right.sequence)
        return { ...item, events: ordered.map(({ action, at }) => ({ action, at })) }
      }),
    }
  }
  return { capture, project }
}
