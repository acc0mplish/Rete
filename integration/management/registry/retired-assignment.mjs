import { fail } from './validation.mjs'

export function assignmentMatches(row, { id, generation, site, binding }) {
  return row?.id === id && row.generation === BigInt(generation) &&
    row.site === site && row.binding === binding
}

export function prepareAssignmentEvidence(db) {
  const read = db.prepare('SELECT id, generation, site, binding FROM retired_assignment WHERE id = ?')
  read.setReadBigInts(true)
  return read
}

export function prepareControlBase(db) {
  const read = db.prepare('SELECT revision, suspended FROM retired_control_base WHERE binding = ?')
  read.setReadBigInts(true)
  return read
}

export function issuanceBase(previous, original) {
  if (original.round) return original.round
  // An untouched generation has no control row. On a move, require evidence
  // that the previous binding really started and ended at zero.
  if (!previous || (assignmentMatches(original.evidence, previous) &&
      original.base?.revision === 0n && original.base.suspended === 0n && original.actions?.length === 0)) {
    return { revision: 0n, suspended: 0n }
  }
  return null
}

// Only newly issued bindings establish evidence. Never backfill existing UUIDs.
export function createAssignmentEvidence(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS retired_assignment (
      id TEXT PRIMARY KEY,
      generation INTEGER NOT NULL,
      site TEXT NOT NULL,
      binding TEXT NOT NULL
    ) STRICT;
    CREATE TABLE IF NOT EXISTS retired_control_base (
      binding TEXT PRIMARY KEY,
      revision INTEGER NOT NULL,
      suspended INTEGER NOT NULL
    ) STRICT
  `)
  const read = prepareAssignmentEvidence(db)
  const readBase = prepareControlBase(db)
  const insertBase = db.prepare('INSERT INTO retired_control_base (binding, revision, suspended) VALUES (?, ?, ?)')
  insertBase.setReadBigInts(true)
  const write = db.prepare(`
    INSERT INTO retired_assignment (id, generation, site, binding) VALUES (?, ?, ?, ?)
    ON CONFLICT(id) DO UPDATE SET generation = excluded.generation,
      site = excluded.site, binding = excluded.binding
  `)
  const total = db.prepare('SELECT total_changes() AS count')
  for (const statement of [write, total]) statement.setReadBigInts(true)

  function matches(target) {
    return assignmentMatches(read.get(target.id), target)
  }

  function save(current) {
    const { id, generation, site, binding } = current
    const { count } = total.get()
    const { changes } = write.run(id, generation, site, binding)
    if (changes !== 1n || total.get().count - count !== 1n || !matches(current)) {
      fail(503, 'unavailable')
    }
  }

  function saveNewBindings(expected, bases) {
    const issued = expected.filter(target => target.changes)
    for (const target of issued) {
      save(target)
      const base = bases.get(target.binding)
      if (!base) continue
      const { count } = total.get()
      const { changes } = insertBase.run(target.binding, base.revision, base.suspended)
      if (changes !== 1n || total.get().count - count !== 1n) fail(503, 'unavailable')
    }
    return function checkEvidence() {
      for (const target of issued) {
        const base = bases.get(target.binding)
        const saved = readBase.get(target.binding)
        if (!matches(target) || saved?.revision !== base?.revision ||
            saved?.suspended !== base?.suspended) fail(503, 'unavailable')
      }
    }
  }

  return { matches, saveNewBindings }
}
