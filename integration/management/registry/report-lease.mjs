import { createLeaseHistoryCheck, createLeaseResultCheck } from './lease-history.mjs'
import { prepareLeaseWrite } from './lease-write.mjs'
import { requireReportWrite } from './report-write.mjs'
import { fail } from './validation.mjs'

const leaseDuration = 60_000
const maxAttempts = 3
const idle = Object.freeze({ state: 'idle' })

export function reconcileReportLease(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_lease (
      operation_id TEXT NOT NULL,
      attempt INTEGER NOT NULL CHECK (attempt BETWEEN 1 AND 3),
      id TEXT NOT NULL,
      generation INTEGER NOT NULL,
      binding TEXT NOT NULL,
      request_id TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      state TEXT NOT NULL CHECK (state IN ('leased', 'started', 'expired', 'closed', 'checking', 'received')),
      claimed_at TEXT NOT NULL,
      started_at TEXT,
      expires_at TEXT NOT NULL,
      PRIMARY KEY (operation_id, attempt),
      UNIQUE (id, generation, request_id)
    ) STRICT;
    CREATE UNIQUE INDEX IF NOT EXISTS report_lease_active ON report_lease(operation_id)
      WHERE state IN ('leased', 'started');
    CREATE TABLE IF NOT EXISTS report_lease_audit (
      ordinal INTEGER PRIMARY KEY,
      operation_id TEXT NOT NULL,
      attempt INTEGER NOT NULL,
      state TEXT NOT NULL,
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_lease_audit_operation_attempt
      ON report_lease_audit(operation_id, attempt, ordinal);
  `)
}

function active(lease) {
  return lease?.state === 'leased' || lease?.state === 'started'
}

function clockReversed(watch, lease, now) {
  return now < watch.started_at || now < lease.claimed_at ||
    (lease.started_at !== null && now < lease.started_at)
}

export function reportLeaseDeadline(claimedAt, watch) {
  const deadline = new Date(Date.parse(claimedAt) + leaseDuration).toISOString()
  return deadline < watch.expires_at ? deadline : watch.expires_at
}

function response(lease, state = lease.state) {
  return { state, operationId: lease.operation_id, attempt: lease.attempt, expiresAt: lease.expires_at }
}

export function createReportLease(db) {
  const writeLease = prepareLeaseWrite(db)
  const checkHistory = createLeaseHistoryCheck(db, reportLeaseDeadline)
  const checkResult = createLeaseResultCheck(db, reportLeaseDeadline)
  const waiting = db.prepare(`
    SELECT * FROM report_watch WHERE binding = ? AND id = ? AND generation = ? AND state = 'waiting'
  `)
  const latest = db.prepare('SELECT * FROM report_lease WHERE operation_id = ? ORDER BY attempt DESC LIMIT 1')
  const expiry = db.prepare(`
    SELECT recorded_at FROM report_lease_audit
    WHERE operation_id = ? AND attempt = ? AND state = 'expired'
    ORDER BY ordinal DESC LIMIT 1
  `)
  const used = db.prepare('SELECT 1 FROM report_lease WHERE id = ? AND generation = ? AND request_id = ?')
  const insert = db.prepare(`
    INSERT INTO report_lease (operation_id, attempt, id, generation, binding, request_id, sequence,
      state, claimed_at, expires_at) VALUES (?, ?, ?, ?, ?, ?, ?, 'leased', ?, ?)
  `)
  const update = db.prepare(`
    UPDATE report_lease SET state = ?, started_at = ? WHERE operation_id = ? AND attempt = ? AND state = ?
  `)
  const audit = db.prepare(`
    INSERT INTO report_lease_audit (operation_id, attempt, state, recorded_at) VALUES (?, ?, ?, ?)
  `)

  function transition(lease, state, now) {
    const startedAt = state === 'started' ? now : lease.started_at
    writeLease({ ...lease, state, started_at: startedAt, recorded_at: now }, () => {
      requireReportWrite(update.run(state, startedAt, lease.operation_id, lease.attempt, lease.state))
      return audit.run(lease.operation_id, lease.attempt, state, now)
    })
  }

  function settle(watch, lease, now) {
    if (active(lease)) {
      if (clockReversed(watch, lease, now)) {
        transition(lease, 'checking', now)
        return 'checking'
      }
      if (now >= lease.expires_at || now >= watch.expires_at) {
        const state = lease.state === 'started' ? 'checking' : 'expired'
        transition(lease, state, now)
        return state
      }
    }

    if (lease?.state === 'expired') {
      const decision = expiry.get(lease.operation_id, lease.attempt)
      if (!decision || now < lease.expires_at || now < decision.recorded_at) {
        transition(lease, 'checking', now)
        return 'checking'
      }
    }

    return lease?.state
  }

  function request(saved, body, now) {
    const watch = waiting.get(saved.binding, saved.id, saved.generation)
    if (!watch) return idle
    const lease = latest.get(watch.operation_id)
    const state = settle(watch, lease, now)

    if (state !== 'leased' && (body.action !== 'claim' || (lease && state !== 'expired') ||
        used.get(saved.id, saved.generation, body.requestId))) return idle

    if (now < watch.started_at || now >= watch.expires_at ||
        body.sequence <= watch.baseline_sequence || body.sequence <= saved.sequence) return idle

    if (state === 'leased') {
      if (body.requestId !== lease.request_id || body.sequence !== lease.sequence) return idle
      if (body.action === 'claim') {
        checkHistory(watch, saved, now)
        return response(lease)
      }
      if (body.operationId !== lease.operation_id || body.attempt !== lease.attempt) return idle
      checkHistory(watch, saved, now)
      transition(lease, 'started', now)
      return response(lease, 'started')
    }

    const attempt = (lease?.attempt ?? 0) + 1
    if (attempt > maxAttempts) return idle
    const expiresAt = reportLeaseDeadline(now, watch)
    checkHistory(watch, saved, now)
    writeLease({
      operation_id: watch.operation_id,
      attempt,
      id: saved.id,
      generation: saved.generation,
      binding: saved.binding,
      request_id: body.requestId,
      sequence: body.sequence,
      state: 'leased',
      claimed_at: now,
      started_at: null,
      expires_at: expiresAt,
      recorded_at: now,
    }, () => {
      requireReportWrite(insert.run(watch.operation_id, attempt, saved.id, saved.generation, saved.binding,
        body.requestId, body.sequence, now, expiresAt))
      return audit.run(watch.operation_id, attempt, 'leased', now)
    })
    return { state: 'leased', operationId: watch.operation_id, attempt, expiresAt }
  }

  return {
    settle,
    request(saved, body, now) {
      try {
        return request(saved, body, now)
      } catch (error) {
        if (error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
        throw error
      }
    },

    finish(watch, state, now, sequence) {
      let lease
      try {
        lease = state === 'received'
          ? checkResult(watch, now, sequence)
          : latest.get(watch.operation_id)
        if (!active(lease)) return
      } catch (error) {
        if (error.code === 'ERR_OUT_OF_RANGE') fail(503, 'unavailable')
        throw error
      }
      if (lease.state === 'leased') {
        transition(lease, 'closed', now)
        return
      }
      const received = state === 'received' && sequence === lease.sequence &&
        !clockReversed(watch, lease, now) && now < watch.expires_at && now < lease.expires_at
      transition(lease, received ? 'received' : 'checking', now)
    },
  }
}
