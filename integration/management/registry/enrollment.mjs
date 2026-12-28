export function readEnrollmentBindings(db) {
  const hasAssignments = db.prepare(
    "SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = 'assignment'",
  ).get()
  const rows = db.prepare(hasAssignments ? `
    SELECT i.id, i.generation, i.active, a.site
    FROM installation AS i
    LEFT JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
  ` : 'SELECT id, generation, active, NULL AS site FROM installation').all()
  return new Map(rows.map(binding => [binding.id, binding]))
}

function transition(previous, current) {
  if (!current.active) return previous?.active && previous.site !== null ? 'retired' : null
  if (!previous) return 'registered'
  if (!previous.active) return 'reactivated'
  if (previous.generation !== current.generation) return 'replaced'
  if (previous.site !== null && previous.site !== current.site) return 'moved'
  return null
}

export function reconcileEnrollment(db, before) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS enrollment_event (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      kind TEXT NOT NULL,
      generation INTEGER NOT NULL,
      site TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS enrollment_event_id_sequence ON enrollment_event(id, sequence);
  `)
  const hasHistory = db.prepare('SELECT 1 FROM enrollment_event WHERE id = ? LIMIT 1')
  const insert = db.prepare(`
    INSERT INTO enrollment_event (id, kind, generation, site, recorded_at) VALUES (?, ?, ?, ?, ?)
  `)
  insert.setReadBigInts(true)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  totalChanges.setReadBigInts(true)
  const findInserted = db.prepare(`
    SELECT id, kind, generation, site, recorded_at FROM enrollment_event WHERE rowid = ?
  `)
  findInserted.setReadBigInts(true)
  const recordedAt = new Date().toISOString()
  const record = (id, kind, generation, site) => {
    const { count } = totalChanges.get()
    const { changes, lastInsertRowid } = insert.run(id, kind, generation, site, recordedAt)
    const row = findInserted.get(lastInsertRowid)
    if (changes !== 1n || totalChanges.get().count - count !== 1n ||
        row?.id !== id || row.kind !== kind || row.generation !== BigInt(generation) ||
        row.site !== site || row.recorded_at !== recordedAt) {
      throw new Error('enrollment event insertion failed')
    }
  }
  for (const current of readEnrollmentBindings(db).values()) {
    const previous = before.get(current.id)
    if (previous?.active && previous.site !== null && !hasHistory.get(current.id)) {
      record(current.id, 'baseline', previous.generation, previous.site)
    }
    const kind = transition(previous, current)
    if (kind) {
      const { generation, site } = kind === 'retired' ? previous : current
      record(current.id, kind, generation, site)
    } else if (current.active && previous.site === null && !hasHistory.get(current.id)) {
      record(current.id, 'baseline', current.generation, current.site)
    }
  }
}

export function createEnrollmentReader(db) {
  const read = db.prepare(`
    SELECT kind, generation, site AS siteId, recorded_at AS recordedAt
    FROM enrollment_event
    WHERE id = ? AND site IN (SELECT value FROM json_each(?))
    ORDER BY sequence DESC
    LIMIT 20
  `)
  return (id, generation, allowedSites) => ({
    generation,
    events: read.all(id, JSON.stringify([...allowedSites])).map(event => ({ ...event })),
  })
}
