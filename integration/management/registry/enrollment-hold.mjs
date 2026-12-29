import { holdDigest, holdJson, holdUnavailable, readEnrollmentHoldImpact } from './enrollment-hold-impact.mjs'
import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

function parseCommand(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) || Reflect.ownKeys(body).length !== 2) {
    fail(400, 'invalid-query')
  }
  const action = Object.getOwnPropertyDescriptor(body, 'action')?.value
  const revision = Object.getOwnPropertyDescriptor(body, 'revision')?.value
  if (!['pause', 'resume'].includes(action) || !holdDigest(revision)) fail(400, 'invalid-query')
  return { action, revision }
}

function project(scopeRevision, state, impact) {
  const { paused, sequence, changedAt } = state
  return { scopeRevision, revision: impact.revision, paused, sequence, ...impact.counts, changedAt }
}

function pauseEnrollment(db, organizationId, impact, changedAt) {
  const auditRecords = impact.approvals.map(row => ({
    organization_id: organizationId, id: row.id, site_id: row.site_id, spki_sha256: row.spki_sha256,
    action: 'invalidate', actor: 'system', recorded_at: changedAt,
  }))
  const before = impact.rows
  const expected = {
    ...before,
    reviews: before.reviews.map(row => ({ ...row, approved_by: null, approved_at: null })),
    reviewAudit: [...before.reviewAudit],
    proofs: [],
  }
  const proofActors = new Set(before.proofs.map(row => holdJson([row.id, row.actor_hash])))
  expected.codes = before.codes.map(row => ({
    ...row,
    digest: null,
    // Proof delete triggers detach code rows tied to that candidate and actor.
    detached: proofActors.has(holdJson([row.id, row.actor_hash])) ? 1 : row.detached,
  }))

  const update = db.prepare(`UPDATE main.enrollment_review SET approved_by = NULL, approved_at = NULL
    WHERE id = ? AND approved_by = ? AND approved_at = ?`)
  const insert = db.prepare(`INSERT INTO main.enrollment_review_audit
    (organization_id, id, site_id, spki_sha256, action, actor, recorded_at) VALUES (?, ?, ?, ?, ?, ?, ?)`)
  insert.setReadBigInts(true)
  for (const row of impact.approvals) {
    if (update.run(row.id, row.approved_by, row.approved_at).changes !== 1) holdUnavailable()
  }
  db.exec('DELETE FROM main.enrollment_proof')
  if (impact.hasCodes) db.exec('UPDATE main.enrollment_code SET digest = NULL WHERE digest IS NOT NULL')

  for (const record of auditRecords) {
    const { changes, lastInsertRowid } = insert.run(...Object.values(record))
    if (changes !== 1n) holdUnavailable()
    const ordinal = String(lastInsertRowid)
    const previous = expected.reviewAudit.at(-1)
    if (previous && BigInt(ordinal) <= BigInt(previous.ordinal)) holdUnavailable()
    expected.reviewAudit.push({ ordinal, ...record })
  }
  return expected
}

export function createEnrollmentHold({ db, organizationId, store, scope, transact }) {
  function execute(member, operation) {
    try {
      return transact(() => {
        const access = scope(member)
        if (!access.admin) fail(403, 'forbidden')
        return operation(access, store.read())
      })
    } catch (error) {
      if (error.code?.startsWith('ERR_SQLITE') || error.code === 'ERR_OUT_OF_RANGE') holdUnavailable()
      throw error
    }
  }

  return {
    enrollmentHold(member) {
      return execute(member, (access, state) =>
        project(access.revision, state, readEnrollmentHoldImpact(db, organizationId, state)))
    },
    enrollmentHoldHistory(member) {
      return execute(member, (access, state) => {
        // The store's replay uses unqualified names. Reject shadowed tables before returning main rows.
        const shadow = db.prepare(`SELECT 1 FROM temp.sqlite_schema
          WHERE lower(name) IN ('enrollment_hold_state', 'enrollment_hold_audit')`).get()
        if (shadow) holdUnavailable()
        readEnrollmentHoldImpact(db, organizationId, state)
        const events = db.prepare(`
          SELECT sequence, action, changed_at AS changedAt, approved, proofs, codes
          FROM main.enrollment_hold_audit ORDER BY sequence DESC LIMIT 20
        `).all().map(row => ({ ...row }))
        return { scopeRevision: access.revision, sequence: state.sequence, events }
      })
    },
    changeEnrollmentHold(member, body) {
      return execute(member, (access, state) => {
        const command = parseCommand(body)
        const before = readEnrollmentHoldImpact(db, organizationId, state)
        const paused = command.action === 'pause'
        if (before.revision !== command.revision || state.paused === paused) fail(409, 'stale-review')
        if (!Number.isSafeInteger(state.sequence + 1)) holdUnavailable()

        const event = {
          actorHash: actorHash(access.configured), action: command.action, ...before.counts,
          changedAt: new Date().toISOString(), revision: before.revision,
        }
        const expected = paused ? pauseEnrollment(db, organizationId, before, event.changedAt) : before.rows
        const next = store.commit(state, event)
        const after = readEnrollmentHoldImpact(db, organizationId, next)
        if (next.sequence !== state.sequence + 1 || next.changedAt !== event.changedAt ||
            next.paused !== paused || next.authority !== state.authority ||
            after.hasCodes !== before.hasCodes || holdJson(after.rows) !== holdJson(expected)) holdUnavailable()
        return project(access.revision, next, after)
      })
    },
  }
}
