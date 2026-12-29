import { createOrganizationGuard } from './binding-integrity.mjs'
import { validKeyId } from './trust-rollout-config.mjs'
import { fail } from './validation.mjs'

export const unavailable = () => fail(503, 'unavailable')
export const classifications = Object.freeze(['target', 'previous', 'unexpected'])

const positiveInteger = value => Number.isSafeInteger(value) && value > 0
const columns = ['singleton', 'organization_id', 'startup', 'active', 'revision', 'previous_key_id', 'target_key_id']
const requiredTables = ['trust_rollout_state', 'trust_rollout_observation', 'trust_rollout_read_audit']
const sameState = (left, right) => columns.every(column => left[column] === right[column])

export function guarded(operation) {
  try {
    return operation()
  } catch (error) {
    if (error?.status) throw error
    unavailable()
  }
}

export function timestamp(value) {
  const time = typeof value === 'string' && value.length === 24 ? Date.parse(value) : NaN
  if (!Number.isFinite(time) || new Date(time).toISOString() !== value) unavailable()
  return time
}

function stateReader(db, organizationId) {
  const find = db.prepare(`SELECT ${columns.join(', ')} FROM trust_rollout_state LIMIT 2`)
  return (allowMissing = false) => {
    const rows = find.all()
    if (rows.length === 0 && allowMissing) return undefined
    const [state] = rows
    if (rows.length !== 1 || state.singleton !== 1 || state.organization_id !== organizationId ||
        typeof state.startup !== 'string' || state.startup.length === 0 ||
        ![0, 1].includes(state.active)) unavailable()
    const { revision, previous_key_id: previous, target_key_id: target } = state
    if (revision === null ? state.active !== 0 || previous !== null || target !== null :
        !positiveInteger(revision) || !validKeyId(previous) || !validKeyId(target) || previous === target) unavailable()
    return state
  }
}

export function readCheckpointState(db, organizationId) {
  createOrganizationGuard(db, organizationId)()
  const integrity = db.prepare('PRAGMA integrity_check(1)').get()
  if (integrity?.integrity_check !== 'ok') unavailable()
  const physicalTable = db.prepare("SELECT 1 FROM sqlite_schema WHERE type = 'table' AND name = ?")
  if (!requiredTables.every(name => physicalTable.get(name))) unavailable()
  return stateReader(db, organizationId)()
}

function createCheckedWrite(db) {
  const totalChanges = db.prepare('SELECT total_changes() AS count')
  totalChanges.setReadBigInts(true)
  return (expected, statement, ...args) => {
    const before = totalChanges.get().count
    if (statement.run(...args).changes !== expected ||
        totalChanges.get().count - before !== BigInt(expected)) unavailable()
  }
}

export function reconcileRolloutStore(db, organizationId, rollout, startup) {
  const checkOrganization = createOrganizationGuard(db, organizationId)
  checkOrganization()
  const tables = db.prepare(`
    SELECT type, name FROM sqlite_schema
    WHERE type IN ('table', 'view') AND lower(name) GLOB 'trust_rollout_*'
  `).all()
  const fresh = tables.length === 0
  if (!fresh && !requiredTables.every(name => tables.some(row => row.type === 'table' && row.name === name))) unavailable()
  if (fresh) db.exec(`
    CREATE TABLE trust_rollout_state (
      singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
      organization_id TEXT NOT NULL,
      startup TEXT NOT NULL,
      active INTEGER NOT NULL CHECK (active IN (0, 1)),
      revision INTEGER,
      previous_key_id TEXT,
      target_key_id TEXT
    ) STRICT;
    CREATE TABLE trust_rollout_observation (
      binding TEXT PRIMARY KEY,
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      site TEXT NOT NULL,
      revision INTEGER NOT NULL,
      sequence INTEGER NOT NULL,
      received_at TEXT NOT NULL,
      status TEXT NOT NULL CHECK (status IN ('target', 'previous', 'unexpected'))
    ) STRICT;
  `)
  const readState = stateReader(db, organizationId)
  const previous = readState(fresh)
  if (rollout && previous?.revision != null) {
    if (rollout.revision < previous.revision ||
        (rollout.revision === previous.revision &&
         (rollout.previousKeyId !== previous.previous_key_id || rollout.targetKeyId !== previous.target_key_id))) {
      fail(400, 'invalid-trust-rollout')
    }
  }
  const next = {
    singleton: 1, organization_id: organizationId,
    startup: !rollout && previous?.active === 0 ? previous.startup : startup,
    active: Number(rollout !== undefined),
    revision: rollout?.revision ?? previous?.revision ?? null,
    previous_key_id: rollout?.previousKeyId ?? previous?.previous_key_id ?? null,
    target_key_id: rollout?.targetKeyId ?? previous?.target_key_id ?? null,
  }
  const checkedWrite = createCheckedWrite(db)
  if (!previous || !sameState(previous, next)) {
    const save = db.prepare(`
      INSERT INTO trust_rollout_state (${columns.join(', ')}) VALUES (1, ?, ?, ?, ?, ?, ?)
      ON CONFLICT(singleton) DO UPDATE SET organization_id = excluded.organization_id,
        startup = excluded.startup, active = excluded.active, revision = excluded.revision,
        previous_key_id = excluded.previous_key_id, target_key_id = excluded.target_key_id
    `)
    checkedWrite(1, save, ...columns.slice(1).map(column => next[column]))
  }
  if (next.active === 0 || previous?.active !== 1 || next.revision !== previous.revision) {
    const { count } = db.prepare('SELECT count(*) AS count FROM trust_rollout_observation').get()
    checkedWrite(count, db.prepare('DELETE FROM trust_rollout_observation'))
    if (db.prepare('SELECT 1 FROM trust_rollout_observation LIMIT 1').get()) unavailable()
  }
  checkOrganization()
  if (!sameState(readState(), next)) unavailable()
  return Object.freeze(next)
}

export function createRolloutStore(db, organizationId, expected) {
  const readState = stateReader(db, organizationId)
  const checkOrganization = createOrganizationGuard(db, organizationId)
  const find = db.prepare('SELECT * FROM trust_rollout_observation WHERE binding = ?')
  const save = db.prepare(`
    INSERT INTO trust_rollout_observation (binding, id, generation, site, revision, sequence, received_at, status)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT(binding) DO UPDATE SET id = excluded.id, generation = excluded.generation,
      site = excluded.site, revision = excluded.revision, sequence = excluded.sequence,
      received_at = excluded.received_at, status = excluded.status
  `)
  const remove = db.prepare('DELETE FROM trust_rollout_observation WHERE binding = ?')
  const checkedWrite = createCheckedWrite(db)
  const findInstallation = db.prepare(`
    SELECT i.fingerprint, i.sequence, i.received_at, a.site, a.binding
    FROM installation AS i
    JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    WHERE i.id = ? AND i.generation = ? AND i.active = 1
  `)

  function checkCurrent() {
    checkOrganization()
    if (!sameState(readState(), expected)) unavailable()
  }

  function write(saved, revision, sequence, receivedAt, status) {
    const { binding, id, generation, site } = saved
    if (status === undefined) checkedWrite(Number(find.get(binding) !== undefined), remove, binding)
    else checkedWrite(1, save, binding, id, generation, site, revision, sequence, receivedAt, status)
    return () => guarded(() => {
      checkCurrent()
      const current = findInstallation.get(id, generation)
      if (!current || current.fingerprint !== saved.fingerprint || current.site !== site ||
          current.binding !== binding || current.sequence !== sequence || current.received_at !== receivedAt) unavailable()
      const stored = find.get(binding)
      if (status === undefined ? stored !== undefined :
          stored?.revision !== revision || stored.id !== id || stored.generation !== generation ||
          stored.site !== site || stored.sequence !== sequence ||
          stored.received_at !== receivedAt || stored.status !== status) unavailable()
    })
  }

  return { checkCurrent, write, find: binding => find.get(binding) }
}
