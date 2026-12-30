import { DatabaseSync } from 'node:sqlite'
import { types } from 'node:util'
import { fail, isDeviceId } from '../../registry/validation.mjs'

const maxEvents = 256
const optionFields = ['organizationId', 'initialize', 'minimumGeneration']
const changeFields = ['actorId', 'memberId', 'targetKey', 'permission', 'checkedAt']
const eligible = new Set(['device.read', 'session.run', 'export', 'member.assign',
  'member.edit', 'policy.release', 'request.approve'])
const targetKeyPattern = /^[a-f0-9]{64}$/
const tables = [
  ['role_withdrawal_state', 'CREATE TABLE role_withdrawal_state (singleton INTEGER PRIMARY KEY, organization_id TEXT NOT NULL, generation INTEGER NOT NULL) STRICT'],
  ['role_withdrawal_events', 'CREATE TABLE role_withdrawal_events (sequence INTEGER PRIMARY KEY, actor_id TEXT NOT NULL, member_id TEXT NOT NULL, target_key TEXT NOT NULL, permission TEXT NOT NULL, checked_at INTEGER NOT NULL) STRICT'],
]

function deny(status = 403) { fail(status, 'organization-role-denied') }

function protect(operation) {
  try { return operation() } catch { deny() }
}

function requireState(condition) { if (!condition) deny() }

function record(value, fields, exact = true) {
  if (value === null || typeof value !== 'object' || types.isProxy(value) ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(value))) deny()
  const descriptors = Object.getOwnPropertyDescriptors(value)
  const keys = Reflect.ownKeys(descriptors)
  if (keys.some(key => typeof key !== 'string' || !fields.includes(key) ||
        !Object.hasOwn(descriptors[key], 'value')) ||
      (exact && (keys.length !== fields.length ||
        fields.some(field => !Object.hasOwn(descriptors, field))))) deny()
  return Object.fromEntries(keys.map(key => [key, descriptors[key].value]))
}

function transact(db, begin, operation) {
  requireState(db.isTransaction === false)
  db.exec(begin)
  try {
    const result = operation()
    db.exec('COMMIT')
    return result
  } catch (error) {
    if (db.isTransaction) {
      try {
        db.exec('ROLLBACK')
      } catch {
        // Keep the original failure after a failed rollback.
      }
    }
    throw error
  }
}

function checkSchema(db, initialize) {
  const rows = db.prepare(`
    SELECT type, name, CASE WHEN length(sql) <= 4096 AND sql IS NOT NULL THEN sql END AS sql
    FROM main.sqlite_schema WHERE type = 'table' AND name NOT LIKE 'sqlite_%' LIMIT 4
  `).all()
  if (initialize) {
    requireState(rows.length === 0)
    for (const [, sql] of tables) db.exec(sql)
    return
  }
  requireState(rows.length === tables.length && tables.every(([name, sql]) =>
    rows.some(row => row.type === 'table' && row.name === name && row.sql === sql)))
}

function readState(db, organizationId, minimumGeneration) {
  checkSchema(db, false)
  const states = db.prepare(`
    SELECT singleton,
           CASE WHEN length(CAST(organization_id AS BLOB)) <= 64 THEN organization_id END AS organization_id,
           generation
    FROM main.role_withdrawal_state LIMIT 2
  `).all()
  requireState(states.length === 1)
  const state = states[0]
  requireState(state.singleton === 1 && state.organization_id === organizationId &&
    Number.isSafeInteger(state.generation) && state.generation >= 0 &&
    state.generation >= minimumGeneration && state.generation <= maxEvents)
  const rows = db.prepare(`
    SELECT sequence,
           CASE WHEN length(CAST(actor_id AS BLOB)) <= 64 THEN actor_id END AS actor_id,
           CASE WHEN length(CAST(member_id AS BLOB)) <= 64 THEN member_id END AS member_id,
           CASE WHEN length(CAST(target_key AS BLOB)) <= 64 THEN target_key END AS target_key,
           CASE WHEN length(CAST(permission AS BLOB)) <= 64 THEN permission END AS permission,
           checked_at
    FROM main.role_withdrawal_events ORDER BY sequence LIMIT ?
  `).all(maxEvents + 1)
  requireState(rows.length === state.generation)
  const events = []
  const seen = new Set()
  let previous = 0
  for (let index = 0; index < rows.length; index++) {
    const row = rows[index]
    requireState(Number.isSafeInteger(row.sequence) && row.sequence === index + 1 &&
      isDeviceId(row.actor_id) && isDeviceId(row.member_id) && row.actor_id !== row.member_id &&
      typeof row.target_key === 'string' && targetKeyPattern.test(row.target_key) &&
      eligible.has(row.permission) && Number.isSafeInteger(row.checked_at) &&
      row.checked_at > 0 && row.checked_at >= previous)
    const pair = `${row.target_key}\0${row.permission}`
    requireState(!seen.has(pair))
    seen.add(pair)
    previous = row.checked_at
    events.push(Object.freeze({
      sequence: row.sequence, actorId: row.actor_id, memberId: row.member_id,
      targetKey: row.target_key, permission: row.permission, checkedAt: row.checked_at,
    }))
  }
  return Object.freeze({ generation: state.generation, events: Object.freeze(events) })
}

function sameRow(left, right) {
  return left.sequence === right.sequence && left.actorId === right.actorId &&
    left.memberId === right.memberId && left.targetKey === right.targetKey &&
    left.permission === right.permission && left.checkedAt === right.checkedAt
}

export function openWithdrawalStore(db, value) {
  return protect(() => {
    requireState(db instanceof DatabaseSync)
    const settings = record(value, optionFields, false)
    requireState(Object.hasOwn(settings, 'organizationId') && isDeviceId(settings.organizationId))
    const initialize = settings.initialize === undefined ? false : settings.initialize
    const minimumGeneration = settings.minimumGeneration === undefined ? 0 : settings.minimumGeneration
    requireState(typeof initialize === 'boolean' && Number.isSafeInteger(minimumGeneration) &&
      minimumGeneration >= 0 && (!initialize || minimumGeneration === 0))
    const { organizationId } = settings
    if (initialize) {
      transact(db, 'BEGIN IMMEDIATE', () => {
        checkSchema(db, true)
        const inserted = db.prepare(`
          INSERT INTO main.role_withdrawal_state (singleton, organization_id, generation)
          VALUES (1, ?, 0)
        `).run(organizationId)
        requireState(inserted.changes === 1)
        const state = readState(db, organizationId, 0)
        requireState(state.generation === 0 && state.events.length === 0)
      })
    } else {
      transact(db, 'BEGIN DEFERRED', () => readState(db, organizationId, minimumGeneration))
    }
    return Object.freeze({
      read() {
        return protect(() => transact(db, 'BEGIN DEFERRED', () =>
          readState(db, organizationId, minimumGeneration)))
      },
      append(expectedGeneration, value) {
        return protect(() => {
          requireState(Number.isSafeInteger(expectedGeneration) &&
            expectedGeneration >= 0 && expectedGeneration < maxEvents)
          const change = record(value, changeFields)
          requireState(isDeviceId(change.actorId) && isDeviceId(change.memberId) &&
            change.actorId !== change.memberId &&
            typeof change.targetKey === 'string' && targetKeyPattern.test(change.targetKey) &&
            eligible.has(change.permission) && Number.isSafeInteger(change.checkedAt) &&
            change.checkedAt > 0)
          return transact(db, 'BEGIN IMMEDIATE', () => {
            const current = readState(db, organizationId, minimumGeneration)
            requireState(current.generation === expectedGeneration && current.generation < maxEvents)
            requireState(!current.events.some(event =>
              event.targetKey === change.targetKey && event.permission === change.permission))
            const previous = current.events.at(-1)?.checkedAt ?? 0
            requireState(change.checkedAt >= previous)
            const sequence = current.generation + 1
            const row = Object.freeze({
              sequence, actorId: change.actorId, memberId: change.memberId,
              targetKey: change.targetKey, permission: change.permission,
              checkedAt: change.checkedAt,
            })
            const updated = db.prepare(`
              UPDATE main.role_withdrawal_state SET generation = ?
              WHERE singleton = 1 AND organization_id = ? AND generation = ?
            `).run(sequence, organizationId, expectedGeneration)
            requireState(updated.changes === 1)
            const inserted = db.prepare(`
              INSERT INTO main.role_withdrawal_events
                (sequence, actor_id, member_id, target_key, permission, checked_at)
              VALUES (?, ?, ?, ?, ?, ?)
            `).run(sequence, change.actorId, change.memberId, change.targetKey,
              change.permission, change.checkedAt)
            requireState(inserted.changes === 1)
            const committed = readState(db, organizationId, minimumGeneration)
            const expected = [...current.events, row]
            requireState(committed.generation === sequence &&
              committed.events.length === expected.length &&
              committed.events.every((event, index) => sameRow(event, expected[index])))
            return committed.events.at(-1)
          })
        })
      },
    })
  })
}
