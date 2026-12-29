import { createHash } from 'node:crypto'
import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

export function reconcileReportControl(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_control (
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      suspended INTEGER NOT NULL CHECK (suspended IN (0, 1)),
      revision INTEGER NOT NULL,
      PRIMARY KEY (id, generation)
    ) STRICT;
    CREATE TABLE IF NOT EXISTS report_control_event (
      sequence INTEGER PRIMARY KEY,
      binding TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('suspend', 'resume')),
      actor TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_control_event_binding
      ON report_control_event(binding, sequence);
  `)
}

export function createReportControl(db, startup) {
  const save = db.prepare(`
    INSERT INTO report_control (id, generation, suspended, revision)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(id, generation) DO UPDATE SET
      suspended = excluded.suspended, revision = excluded.revision
  `)
  const audit = db.prepare(`
    INSERT INTO report_control_event (binding, action, actor, recorded_at) VALUES (?, ?, ?, ?)
  `)
  audit.setReadBigInts(true)
  const storedControl = db.prepare(`
    SELECT id, generation, suspended, revision FROM report_control WHERE id = ? AND generation = ?
  `)
  storedControl.setReadBigInts(true)
  const recent = db.prepare(`
    SELECT sequence, binding, action, actor, recorded_at AS recordedAt FROM report_control_event
    WHERE binding = ? ORDER BY sequence DESC LIMIT 20
  `)
  recent.setReadBigInts(true)
  const totalChanges = db.prepare('SELECT total_changes() AS count')

  function revision(saved) {
    const { report_control_revision: value, report_suspended: flag } = saved
    if (value === null ? flag !== null :
        !Number.isSafeInteger(value) || value <= 0 || (flag !== 0 && flag !== 1)) {
      fail(503, 'unavailable')
    }
    return createHash('sha256').update(JSON.stringify([
      startup, saved.id, saved.generation, saved.site, saved.binding, value ?? 0,
    ])).digest('hex')
  }

  function controlView(saved, events) {
    return {
      id: saved.id,
      generation: saved.generation,
      suspended: Boolean(saved.report_suspended),
      revision: revision(saved),
      events: events.map(({ action, actor, recordedAt }) => ({ action, actor, recordedAt })),
    }
  }

  return {
    read(saved) {
      return controlView(saved, recent.all(saved.binding))
    },
    write(saved, actor, body) {
      if (body === null || typeof body !== 'object' ||
          ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
          Reflect.ownKeys(body).length !== 2 || !Object.hasOwn(body, 'action') ||
          !Object.hasOwn(body, 'revision') || !['suspend', 'resume'].includes(body.action) ||
          typeof body.revision !== 'string' || !/^[0-9a-f]{64}$/.test(body.revision)) {
        fail(400, 'invalid-control')
      }
      const suspended = body.action === 'suspend'
      if (body.revision !== revision(saved) || suspended === Boolean(saved.report_suspended)) {
        fail(409, 'stale-control')
      }

      const next = (saved.report_control_revision ?? 0) + 1
      if (!Number.isSafeInteger(next)) fail(503, 'unavailable')

      const { id, generation, binding } = saved
      const { action } = body
      const recordedAt = new Date().toISOString()
      const previousEvents = recent.all(binding)
      const before = totalChanges.get().count
      requireReportWrite(save.run(id, generation, Number(suspended), next))
      const recorded = audit.run(binding, action, actor, recordedAt)
      requireReportWrite({ changes: Number(recorded.changes) })
      if (totalChanges.get().count - before !== 2) fail(503, 'unavailable')

      const expectedEvents = [
        { sequence: BigInt(recorded.lastInsertRowid), binding, action, actor, recordedAt },
        ...previousEvents.slice(0, 19),
      ]
      const verify = () => {
        const stored = storedControl.get(id, generation)
        if (!stored || stored.id !== id || stored.generation !== BigInt(generation) ||
            stored.suspended !== BigInt(suspended) || stored.revision !== BigInt(next)) {
          fail(503, 'unavailable')
        }
        const events = recent.all(binding)
        if (events.length !== expectedEvents.length || events.some((event, index) => {
          const expected = expectedEvents[index]
          return event.sequence !== expected.sequence || event.binding !== expected.binding ||
            event.action !== expected.action || event.actor !== expected.actor ||
            event.recordedAt !== expected.recordedAt
        })) fail(503, 'unavailable')

        return controlView({
          ...saved, id: stored.id, generation: Number(stored.generation),
          report_suspended: Number(stored.suspended), report_control_revision: Number(stored.revision),
        }, events)
      }
      return { control: verify(), verify }
    },
  }
}
