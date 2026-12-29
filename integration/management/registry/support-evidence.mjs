import { randomUUID } from 'node:crypto'
import { fail } from './validation.mjs'

// Only for a dedicated synthetic database. All state changes run under one writer lock.
export function createSupportEvidence(db, organizationId, generation, sessions) {
  function verify(result, actual, expected) {
    if (result.changes !== 1 || !actual ||
        Object.keys(expected).some(key => actual[key] !== expected[key])) fail(503, 'evidence-unavailable')
  }

  let pendingClock
  function transaction(operation) {
    db.exec('BEGIN IMMEDIATE')
    try {
      const result = operation()
      if (pendingClock) verify(pendingClock.result, clock.get(), pendingClock.expected)
      db.exec('COMMIT')
      pendingClock?.onCommit()
      return result
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK')
      throw error
    } finally {
      pendingClock = undefined
    }
  }

  const bindings = new Map(sessions.map(session => [session.id, JSON.stringify(session)]))
  const authority = { organization_id: organizationId, generation }
  let organization, session, clock
  transaction(() => {
    db.exec(`
      CREATE TABLE IF NOT EXISTS support_organization (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        organization_id TEXT NOT NULL,
        generation INTEGER NOT NULL
      ) STRICT;
      CREATE TABLE IF NOT EXISTS support_session (
        generation INTEGER NOT NULL,
        id TEXT NOT NULL,
        binding TEXT NOT NULL,
        state TEXT NOT NULL,
        PRIMARY KEY (generation, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS support_consent (
        generation INTEGER NOT NULL,
        id TEXT NOT NULL,
        request TEXT NOT NULL,
        state TEXT NOT NULL CHECK (state IN ('pending', 'approved', 'denied', 'consumed')),
        PRIMARY KEY (generation, id)
      ) STRICT;
      CREATE TABLE IF NOT EXISTS support_clock (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        wall INTEGER NOT NULL, effective INTEGER NOT NULL, tick INTEGER NOT NULL, epoch TEXT NOT NULL
      ) STRICT;
    `)
    organization = db.prepare('SELECT organization_id, generation FROM support_organization WHERE singleton = 1')
    session = db.prepare('SELECT binding, state FROM support_session WHERE generation = ? AND id = ?')
    if (!db.prepare('PRAGMA table_info(support_clock)').all().some(row => row.name === 'anchor')) {
      db.exec('ALTER TABLE support_clock ADD COLUMN anchor INTEGER NOT NULL DEFAULT 0')
      db.exec('UPDATE support_clock SET anchor = effective')
    }
    clock = db.prepare('SELECT wall, effective, tick, epoch, anchor FROM support_clock WHERE singleton = 1')
    const saved = organization.get()
    if (saved && (saved.organization_id !== organizationId || saved.generation > generation)) {
      fail(409, 'stale-organization')
    }
    const result = saved
      ? db.prepare('UPDATE support_organization SET generation = ? WHERE singleton = 1').run(generation)
      : db.prepare('INSERT INTO support_organization VALUES (1, ?, ?)').run(organizationId, generation)
    verify(result, organization.get(), authority)
    // Only seed a legacy database. Missing live timing evidence must not reset the floor.
    if (!clock.get() && !db.prepare("SELECT 1 FROM support_consent WHERE json_type(request, '$.epoch') IS NOT NULL LIMIT 1").get()) {
      let wall = 0
      for (const row of db.prepare('SELECT state FROM support_session').iterate()) {
        const floor = JSON.parse(row.state).consentClock ?? 0
        if (!Number.isSafeInteger(floor) || floor < 0) fail(503, 'clock-unavailable')
        wall = Math.max(wall, floor)
      }
      const epoch = randomUUID()
      const inserted = db.prepare('INSERT INTO support_clock VALUES (1, ?, ?, 0, ?, ?)').run(wall, wall, epoch, wall)
      verify(inserted, clock.get(), { wall, effective: wall, tick: 0, epoch, anchor: wall })
    } else if (clock.get()?.epoch === '') {
      const seed = { ...clock.get(), epoch: randomUUID() }
      verify(db.prepare('UPDATE support_clock SET epoch = ? WHERE singleton = 1').run(seed.epoch),
        clock.get(), seed)
    }
    const insert = db.prepare('INSERT INTO support_session VALUES (?, ?, ?, ?)')
    const state = JSON.stringify({ input: true, transfer: true, stop: null })
    for (const [id, binding] of bindings) {
      const existing = session.get(generation, id)
      if (!existing) {
        verify(insert.run(generation, id, binding, state), session.get(generation, id), { binding, state })
      } else if (existing.binding !== binding) fail(409, 'session-binding-changed')
    }
  })

  const updateClock = db.prepare('UPDATE support_clock SET wall = ?, effective = ?, tick = ?, epoch = ?, anchor = ? WHERE singleton = 1')
  const updateSession = db.prepare('UPDATE support_session SET state = ? WHERE generation = ? AND id = ?')
  const consent = db.prepare('SELECT request, state FROM support_consent WHERE generation = ? AND id = ?')
  const insertConsent = db.prepare("INSERT INTO support_consent VALUES (?, ?, ?, 'pending')")
  const updateConsent = db.prepare('UPDATE support_consent SET state = ? WHERE generation = ? AND id = ?')

  // Roll back a failed proof write without discarding an already observed deadline.
  function writeConsent(write) {
    db.exec('SAVEPOINT proof')
    try {
      write()
    } catch (error) {
      if (!db.isTransaction) fail(503, 'evidence-unavailable')
      db.exec('ROLLBACK TO proof')
      db.exec('RELEASE proof')
      return { error }
    }
    db.exec('RELEASE proof')
  }

  return {
    transact(operation) {
      return transaction(() => {
        const current = organization.get()
        if (current?.generation !== generation || current.organization_id !== organizationId) fail(409, 'stale-organization')
        return operation()
      })
    },
    readClock() {
      return clock.get()
    },
    saveClock({ wall, effective, tick, epoch, anchor }, onCommit) {
      const result = updateClock.run(wall, effective, tick, epoch, anchor)
      const expected = { wall, effective, tick, epoch, anchor }
      verify(result, clock.get(), expected)
      pendingClock = { result, expected, onCommit }
    },
    readSession(id) {
      return JSON.parse(session.get(generation, id).state)
    },
    saveSession(id, state) {
      const encoded = JSON.stringify(state)
      verify(updateSession.run(encoded, generation, id), session.get(generation, id),
        { binding: bindings.get(id), state: encoded })
    },
    readConsent(id) {
      const saved = consent.get(generation, id)
      if (!saved) fail(404, 'not-found')
      return { ...JSON.parse(saved.request), state: saved.state }
    },
    insertConsent(id, request) {
      const encoded = JSON.stringify(request)
      return writeConsent(() => verify(insertConsent.run(generation, id, encoded),
        consent.get(generation, id), { request: encoded, state: 'pending' }))
    },
    saveConsent(id, state) {
      const request = consent.get(generation, id)?.request
      return writeConsent(() => verify(updateConsent.run(state, generation, id),
        consent.get(generation, id), { request, state }))
    },
  }
}
