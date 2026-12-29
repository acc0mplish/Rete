import { isDeepStrictEqual } from 'node:util'
import { assignmentMatches, issuanceBase, prepareAssignmentEvidence, prepareControlBase } from './retired-assignment.mjs'
import { fieldRecoveryStates, verifyFieldRecoveryHistory } from './field-recovery.mjs'
import { isOperationId } from './receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

function prepareControlReader(db) {
  const read = db.prepare('SELECT suspended, revision FROM report_control WHERE id = ? AND generation = ?')
  read.setReadBigInts(true)
  return read
}

function historyReaders(db, has = () => true) {
  const readEvents = has('field_recovery_event') && db.prepare(`
    SELECT sequence, id, generation, action, actor_hash, recorded_at
    FROM field_recovery_event WHERE binding = ? AND report_control_revision = ?
    ORDER BY sequence LIMIT 3
  `)
  const readTransitions = has('field_recovery_audit') && db.prepare(`
    SELECT id, generation, action, actor_hash, recorded_at
    FROM field_recovery_audit
    WHERE binding = ? AND report_control_revision = ? AND action <> 'read'
    ORDER BY rowid LIMIT 3
  `)

  return { readEvents, readTransitions }
}

// Legacy tables may first appear during reconciliation. Reopen readers at each
// checkpoint so a previously absent row cannot become evidence during startup.
function retirementReader(db) {
  const exists = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
  const has = name => Boolean(exists.get(name))
  const assignment = has('retired_assignment') && prepareAssignmentEvidence(db)
  const bases = has('retired_control_base') && prepareControlBase(db)
  const control = has('report_control') && prepareControlReader(db)
  const actions = has('report_control_event') && db.prepare(`
    SELECT sequence, action, actor, recorded_at FROM report_control_event WHERE binding = ? ORDER BY sequence
  `)
  const { readEvents, readTransitions } = historyReaders(db, has)
  for (const read of [actions, readEvents, readTransitions]) {
    if (read) read.setReadBigInts(true)
  }
  return ({ id, generation, binding }) => {
    const evidence = assignment ? assignment.get(id) ?? null : null
    const round = control ? control.get(id, generation) ?? null : null
    const suspended = round?.suspended === 1n && binding != null
    return {
      evidence, round, base: bases && binding != null ? bases.get(binding) ?? null : null,
      actions: actions && binding != null ? actions.all(binding) : null,
      events: suspended && readEvents ? readEvents.all(binding, round.revision) : [],
      transitions: suspended && readTransitions ? readTransitions.all(binding, round.revision) : [],
    }
  }
}

function supportedRound({ base, actions, round }) {
  if (!base || !actions || !round || !validControl(round.suspended, round.revision) ||
      typeof base.revision !== 'bigint' || base.revision < 0n ||
      base.suspended !== base.revision % 2n ||
      base.revision + BigInt(actions.length) !== round.revision) return null
  let suspended = base.suspended
  let sequence = 0n
  for (const event of actions) {
    if (typeof event.sequence !== 'bigint' || event.sequence <= sequence ||
        event.action !== (suspended ? 'resume' : 'suspend')) return null
    sequence = event.sequence
    suspended = 1n - suspended
  }
  return suspended === round.suspended ? round : null
}

export function captureRetirements(db, before, expected) {
  const retained = new Set(expected.map(target => target.id))
  const inputs = new Map()
  const retiring = [...before.values()].filter(row => row.active && !retained.has(row.id))
  const read = (retiring.length || expected.some(target => target.changes)) && retirementReader(db)
  for (const previous of retiring) inputs.set(previous.id, read(previous))
  const bases = new Map()
  const issued = []
  for (const target of expected) {
    if (!target.changes || !isDeviceId(target.id) || !Number.isSafeInteger(target.generation)) continue
    const prior = before.get(target.id)
    const previous = prior?.generation === target.generation ? prior : null
    const original = read(previous ?? target)
    bases.set(target.binding, issuanceBase(previous, original))
    issued.push({ target, round: original.round })
  }
  return {
    inputs, bases,
    check() {
      if (!inputs.size && !issued.length) return
      const read = retirementReader(db)
      for (const { target, round } of issued) {
        const current = read(target)
        if (!isDeepStrictEqual(round, current.round) || current.actions?.length) fail(503, 'unavailable')
      }
      for (const previous of retiring) {
        const original = inputs.get(previous.id)
        const current = read(previous)
        if (original.actions === null && current.actions?.length === 0) current.actions = null
        if (!isDeepStrictEqual(original, current)) fail(503, 'unavailable')
      }
    },
  }
}

const tables = ['retired_recovery_binding', 'retired_recovery_witness']
const columns = ['sequence', 'id', 'generation', 'site', 'binding', 'retired_at', 'suspended', 'control_revision']

function snapshotReaders(db) {
  return tables.map(table => {
    const select = `SELECT ${columns.join(', ')} FROM ${table}`
    const bySequence = db.prepare(`${select} WHERE sequence = ? LIMIT 2`)
    const byDevice = db.prepare(`${select} WHERE id = ? AND generation = ? LIMIT 2`)
    bySequence.setReadBigInts(true)
    byDevice.setReadBigInts(true)
    return (sequence, id, generation) => {
      const events = bySequence.all(sequence)
      const devices = byDevice.all(id, generation)
      if (!events.length && !devices.length) return null
      if (events.length !== 1 || devices.length !== 1) fail(503, 'unavailable')
      requireMatch(events[0], devices[0])
      return events[0]
    }
  })
}

function requireMatch(snapshot, other) {
  if (!snapshot || !other || columns.some(key => snapshot[key] !== other[key])) fail(503, 'unavailable')
}

export function createRetiredRecoveryRecorder(db, retirements) {
  const inserts = tables.map(table => {
    db.exec(`CREATE TABLE IF NOT EXISTS ${table} (
      sequence INTEGER PRIMARY KEY,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      site TEXT NOT NULL,
      binding TEXT NOT NULL,
      retired_at TEXT NOT NULL,
      suspended INTEGER,
      control_revision INTEGER
    ) STRICT`)
    db.exec(`CREATE INDEX IF NOT EXISTS ${table}_device ON ${table} (id, generation)`)
    const insert = db.prepare(`INSERT INTO ${table} (${columns.join(', ')}) VALUES (?, ?, ?, ?, ?, ?, ?, ?)`)
    insert.setReadBigInts(true)
    return insert
  })
  const readers = snapshotReaders(db)
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  totalChanges.setReadBigInts(true)

  const recorded = new Map()
  const find = db.prepare('SELECT id, kind, generation, site, recorded_at FROM enrollment_event WHERE sequence = ?')
  find.setReadBigInts(true)

  function record(sequence, previous, retiredAt) {
    const { id, generation, site, binding } = previous
    const original = retirements.inputs.get(id)
    if (!original) fail(503, 'unavailable')
    if (!assignmentMatches(original.evidence, previous)) {
      recorded.set(id, { sequence, retiredAt, snapshot: null })
      return
    }
    const control = supportedRound(original)
    const snapshot = {
      sequence, id, generation: BigInt(generation), site, binding, retired_at: retiredAt,
      suspended: control?.suspended ?? null,
      control_revision: control?.revision ?? null,
    }
    const values = columns.map(key => snapshot[key])
    for (const insert of inserts) {
      const { count } = totalChanges.get()
      const { changes } = insert.run(...values)
      if (changes !== 1n || totalChanges.get().count - count !== 1n) fail(503, 'unavailable')
    }
    for (const reader of readers) requireMatch(snapshot, reader(sequence, id, generation))
    recorded.set(id, { sequence, retiredAt, snapshot })
  }

  function check(before) {
    retirements.check()
    for (const id of retirements.inputs.keys()) {
      const { generation, site } = before.get(id)
      if (site === null) continue
      const saved = recorded.get(id)
      if (!saved) fail(503, 'unavailable')
      const event = find.get(saved.sequence)
      if (event?.kind !== 'retired' || event.id !== id || event.generation !== BigInt(generation) ||
          event.site !== site || event.recorded_at !== saved.retiredAt) fail(503, 'unavailable')
      for (const reader of readers) {
        const row = reader(saved.sequence, id, generation)
        if (saved.snapshot) requireMatch(saved.snapshot, row)
        else if (row) fail(503, 'unavailable')
      }
    }
  }
  return { record, check }
}

function validControl(suspended, revision) {
  return (suspended === 0n || suspended === 1n) &&
    typeof revision === 'bigint' && revision > 0n && revision <= BigInt(Number.MAX_SAFE_INTEGER)
}

export function createRetiredRecovery(db) {
  const [readBinding, readWitness] = snapshotReaders(db)
  const find = db.prepare(`
    SELECT kind, id, generation, site, recorded_at FROM enrollment_event WHERE sequence = ?
  `)
  find.setReadBigInts(true)
  const readControl = prepareControlReader(db)
  const { readEvents, readTransitions } = historyReaders(db)

  return ({ id, generation, siteId, retiredAt, retirementSequence }) => {
    const retiredTime = Date.parse(retiredAt)
    if (typeof retirementSequence !== 'string' || !/^[1-9][0-9]{0,18}$/.test(retirementSequence) ||
        !isDeviceId(id) || !isSiteId(siteId) || !Number.isSafeInteger(generation) || generation < 1 ||
        !Number.isFinite(retiredTime) || new Date(retiredTime).toISOString() !== retiredAt) {
      fail(503, 'unavailable')
    }
    const sequence = BigInt(retirementSequence)
    if (sequence > 9223372036854775807n) fail(503, 'unavailable')
    const saved = find.get(sequence)
    if (saved?.kind !== 'retired' || saved.id !== id || saved.generation !== BigInt(generation) ||
        saved.site !== siteId || saved.recorded_at !== retiredAt) fail(503, 'unavailable')
    const snapshot = readBinding(sequence, id, generation)
    const witness = readWitness(sequence, id, generation)
    if (!snapshot && !witness) return 'unknown'
    requireMatch(snapshot, witness)

    const { binding, suspended, control_revision: revision } = snapshot
    if (snapshot.id !== id || snapshot.generation !== saved.generation ||
        snapshot.site !== siteId || snapshot.retired_at !== retiredAt || !isOperationId(binding)) {
      fail(503, 'unavailable')
    }
    if (suspended === null && revision === null) return 'unknown'
    if (!validControl(suspended, revision)) fail(503, 'unavailable')
    if (suspended === 0n) return 'unknown'

    const control = readControl.get(id, generation)
    if (!control) return 'unknown'
    if (!validControl(control.suspended, control.revision)) fail(503, 'unavailable')
    if (control.suspended !== suspended || control.revision !== revision) return 'unknown'
    const history = verifyFieldRecoveryHistory({ id, generation }, readEvents.all(binding, revision),
      readTransitions.all(binding, revision))
    if (history.some(event => Date.parse(event.recorded_at) > retiredTime)) fail(503, 'unavailable')
    return history.length ? fieldRecoveryStates[history.length] : 'unknown'
  }
}
