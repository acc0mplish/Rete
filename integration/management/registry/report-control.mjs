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
  const recent = db.prepare(`
    SELECT action, actor, recorded_at AS recordedAt FROM report_control_event
    WHERE binding = ? ORDER BY sequence DESC LIMIT 20
  `)

  function revision(saved) {
    return createHash('sha256').update(JSON.stringify([
      startup, saved.id, saved.generation, saved.site, saved.binding, saved.report_control_revision ?? 0,
    ])).digest('hex')
  }

  function read(saved) {
    return {
      id: saved.id,
      generation: saved.generation,
      suspended: Boolean(saved.report_suspended),
      revision: revision(saved),
      events: recent.all(saved.binding).map(event => ({ ...event })),
    }
  }

  return {
    read,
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
      requireReportWrite(save.run(saved.id, saved.generation, Number(suspended), next))
      requireReportWrite(audit.run(saved.binding, body.action, actor, new Date().toISOString()))
      return read({ ...saved, report_suspended: suspended, report_control_revision: next })
    },
  }
}
