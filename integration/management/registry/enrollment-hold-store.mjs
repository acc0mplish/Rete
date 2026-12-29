import { randomBytes } from 'node:crypto'
import { createOrganizationGuard } from './binding-integrity.mjs'
import { checkApprovalSchema } from './enrollment-hold-approval.mjs'
import { beginHoldSchema, checkHoldGuards, installHoldGuards } from './enrollment-hold-guards.mjs'
import { actorHash } from './receipts.mjs'
import { beginWriterVersion } from './enrollment-writer-version.mjs'
import { fail } from './validation.mjs'
import {
  appendDigest, auditSchema, emptyLedger, eventValues, holdDigest, isCount, isDigest, replayAudit, unavailable,
} from './enrollment-hold-audit.mjs'

const marker = 'CREATE INDEX enrollment_hold_marker ON organization (id)'
const stateSchema = `
  CREATE TABLE enrollment_hold_state (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    organization_id TEXT NOT NULL,
    sequence INTEGER NOT NULL CHECK (sequence >= 0),
    paused INTEGER NOT NULL CHECK (paused IN (0, 1)),
    changed_at TEXT,
    authority TEXT NOT NULL,
    admin_digest TEXT NOT NULL,
    audit_digest TEXT NOT NULL,
    state_digest TEXT NOT NULL
  ) STRICT;
`

function stateDigest(state) {
  return holdDigest([
    'enrollment-hold-state', state.organization_id, state.sequence, state.paused, state.changed_at,
    state.authority, state.admin_digest, state.audit_digest,
  ])
}

function guarded(operation) {
  try {
    return operation()
  } catch (error) {
    if (error?.status === 403 || error?.status === 503) throw error
    unavailable()
  }
}

function checkSchema(db) {
  const entries = db.prepare(`
    SELECT name, sql FROM main.sqlite_schema
    WHERE name IN ('enrollment_hold_marker', 'enrollment_hold_state', 'enrollment_hold_audit')
  `).all()
  const schema = new Map(entries.map(entry => [entry.name, entry.sql]))
  if (schema.get('enrollment_hold_marker') !== marker ||
      schema.get('enrollment_hold_state') !== stateSchema.trim().slice(0, -1) ||
      schema.get('enrollment_hold_audit') !== auditSchema.trim().slice(0, -1)) unavailable()
}

function snapshot(row) {
  return {
    sequence: row.sequence, paused: Boolean(row.paused), changedAt: row.changed_at, authority: row.authority,
  }
}

export function reconcileEnrollmentHold(db, organizationId, membersMap) {
  return guarded(() => {
    if (!db.isTransaction) unavailable()
    const checkOrganization = createOrganizationGuard(db, organizationId)
    checkOrganization()

    const administrators = [...membersMap.values()]
      .filter(member => member.role === 'admin')
      .sort((left, right) => left.id < right.id ? -1 : Number(left.id > right.id))
    const admins = new Set(administrators.map(actorHash))
    const adminDigest = holdDigest([...admins])
    const newAuthority = () => randomBytes(32).toString('hex')

    const legacy = beginHoldSchema(db)
    // A missing assignment table may be rebuilt only on an unpaused startup.
    const rebuild = !legacy && !db.prepare(
      "SELECT 1 FROM main.sqlite_schema WHERE type = 'table' AND name = 'assignment'",
    ).get()
    const writers = beginWriterVersion(db, rebuild)
    let pending = legacy || rebuild
    if (!legacy) checkApprovalSchema(db, true)

    function load() {
      checkOrganization()
      checkSchema(db)
      writers.check()
      if (!pending || !legacy) {
        checkHoldGuards(db, pending && rebuild)
        checkApprovalSchema(db)
      }
      const rows = db.prepare('SELECT * FROM enrollment_hold_state LIMIT 2').all()
      const row = rows[0]
      if (rows.length !== 1 || row.singleton !== 1 || row.organization_id !== organizationId ||
          !isCount(row.sequence) || row.paused !== row.sequence % 2 ||
          !isDigest(row.authority) || !isDigest(row.admin_digest) || !isDigest(row.audit_digest) ||
          row.state_digest !== stateDigest(row)) unavailable()
      replayAudit(db, organizationId, row)
      if (pending && row.paused) unavailable()
      return row
    }

    const totalChanges = db.prepare('SELECT total_changes() AS count')
    function write(sql, ...parameters) {
      const before = totalChanges.get().count
      const { changes } = db.prepare(sql).run(...parameters)
      if (changes !== 1 || totalChanges.get().count !== before + 1) unavailable()
    }

    let expectedDigest
    if (legacy) {
      db.exec(`${marker}; ${stateSchema} ${auditSchema}`)
      const initial = {
        organization_id: organizationId, sequence: 0, paused: 0, changed_at: null,
        authority: newAuthority(), admin_digest: adminDigest, audit_digest: emptyLedger(organizationId),
      }
      expectedDigest = stateDigest(initial)
      write('INSERT INTO enrollment_hold_state VALUES (1, ?, 0, 0, NULL, ?, ?, ?, ?)',
        organizationId, initial.authority, adminDigest, initial.audit_digest, expectedDigest)
    } else {
      const previous = load()
      expectedDigest = previous.state_digest
      if (previous.admin_digest !== adminDigest) {
        const authority = newAuthority()
        expectedDigest = stateDigest({ ...previous, authority, admin_digest: adminDigest })
        write(`
          UPDATE enrollment_hold_state SET authority = ?, admin_digest = ?, state_digest = ?
          WHERE singleton = 1 AND state_digest = ?
        `, authority, adminDigest, expectedDigest, previous.state_digest)
      }
    }

    const initialized = load()
    if (initialized.state_digest !== expectedDigest) unavailable()
    const authority = initialized.authority
    function current() {
      const row = load()
      if (row.authority !== authority) fail(403, 'forbidden')
      return row
    }

    return {
      finishWriterVersion: () => guarded(writers.finish),
      finishStartup: () => guarded(() => {
        if (pending) {
          installHoldGuards(db, legacy)
          if (legacy) checkApprovalSchema(db, true)
          pending = false
        }
        current()
      }),
      read: () => guarded(() => snapshot(current())),
      commit: (state, event) => guarded(() => {
        if (!db.isTransaction) unavailable()
        const previous = current()
        const saved = snapshot(previous)
        if (!state || Reflect.ownKeys(state).length !== Object.keys(saved).length ||
            !Object.keys(saved).every(key => Object.hasOwn(state, key) && state[key] === saved[key])) unavailable()
        const sequence = previous.sequence + 1
        if (!isCount(sequence)) unavailable()
        const values = eventValues(event, sequence)
        if (!admins.has(values[0])) unavailable()
        const changedAt = values[5]
        const digest = appendDigest(previous.audit_digest, sequence, values)
        const next = {
          ...previous, sequence, paused: sequence % 2, changed_at: changedAt, audit_digest: digest,
        }
        const nextDigest = stateDigest(next)
        write('INSERT INTO enrollment_hold_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)',
          sequence, organizationId, ...values)
        write(`
          UPDATE enrollment_hold_state SET sequence = ?, paused = ?, changed_at = ?, audit_digest = ?, state_digest = ?
          WHERE singleton = 1 AND state_digest = ?
        `, sequence, next.paused, changedAt, digest, nextDigest, previous.state_digest)
        if (sequence === 1) writers.firstHold()
        const committed = load()
        if (committed.state_digest !== nextDigest) unavailable()
        return snapshot(committed)
      }),
    }
  })
}
