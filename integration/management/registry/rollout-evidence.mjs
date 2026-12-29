import { createHash } from 'node:crypto'
import { timeTransition } from './report-watch.mjs'
import { loadSnapshot } from './rollout-retain.mjs'
import { fail } from './validation.mjs'
import { createWatchAttempts } from './watch-attempts.mjs'

const unavailable = () => fail(503, 'unavailable')

export function prepareRolloutEvidence(db) {
  const find = db.prepare('SELECT * FROM report_watch WHERE operation_id = ?')
  const watchLog = db.prepare('SELECT * FROM report_watch_audit WHERE operation_id = ? ORDER BY ordinal')
  const leaseLog = db.prepare(`SELECT a.*, l.request_id, l.sequence, l.expires_at FROM report_lease_audit a
    JOIN report_lease l USING (operation_id, attempt) WHERE a.operation_id = ? ORDER BY a.ordinal`)
  const request = db.prepare('SELECT request_id FROM report_lease WHERE operation_id = ? AND attempt = ?')
  // Reuse watch and bidirectional attempt-evidence checks without settling live leases.
  const attempts = createWatchAttempts(db, (_, lease) => lease.state)
  // Pin the observed prefixes, including request identities. Later settlement may
  // append an audit with an earlier wall time, but cannot rewrite this observation.
  const digest = (events, count) => createHash('sha256').update(JSON.stringify(events.slice(0, count))).digest('hex')
  function prefix(events, pin) {
    if (!pin) return events
    const count = Number(pin.slice(0, 1))
    if (!Number.isInteger(count) || count > events.length || pin !== count + digest(events, count)) unavailable()
    return events.slice(0, count)
  }
  function pin(events) {
    return events.length + digest(events, events.length)
  }
  function evidence(snapshot, target, asOf, proof) {
    const watch = find.get(target.watch_id)
    if (!watch || watch.actor_hash !== snapshot.actor_hash) unavailable()
    // Historical targets can outlive the installation. Use the retained watch sequence.
    const checked = attempts({ ...target, sequence: watch.sequence ?? watch.baseline_sequence }, watch)
    if (proof != null && !/^[12][a-f0-9]{64}[0-9][a-f0-9]{64}$/.test(proof)) unavailable()
    const history = prefix(watchLog.all(target.watch_id), proof?.slice(0, 65))
    const audit = prefix(leaseLog.all(target.watch_id), proof?.slice(65))
    const rows = []
    for (const event of audit) {
      if (asOf && event.recorded_at > asOf) break
      if (event.state === 'leased') {
        rows.push({ ...checked[event.attempt - 1], state: 'leased', startedAt: null })
      } else {
        const row = rows.at(-1)
        row.state = event.state
        if (event.state === 'started') row.startedAt = event.recorded_at
      }
    }
    const last = rows.at(-1)
    if (history.length === 1 || (asOf && watch.finished_at > asOf)) {
      return { watch: { ...watch, state: 'waiting', finished_at: null, sequence: null }, rows }
    }
    let success
    if (watch.state === 'received' && (checked.length === 0 || last?.state === 'received')) {
      const attempt = last?.attempt ?? 0
      const requestId = last ? request.get(target.watch_id, attempt)?.request_id : null
      if (last && !requestId) unavailable()
      success = { outcome: 'success', attempt, requestId, sequence: watch.sequence, receivedAt: watch.finished_at }
    }
    return { watch, rows, success }
  }
  evidence.pin = id => id === null ? null : pin(watchLog.all(id)) + pin(leaseLog.all(id))
  return evidence
}

export function verifyReceiptRequests(db, operationId) {
  const scope = operationId === undefined ? '' : 'WHERE operation_id = ?'
  const claims = db.prepare(`
    SELECT operation_id, id FROM rollout_receipt ${scope}
    UNION
    SELECT operation_id, id FROM rollout_result ${scope || 'WHERE 1'} AND outcome = 'success'
    ORDER BY operation_id, id
  `)
  const result = db.prepare('SELECT * FROM rollout_result WHERE operation_id = ? AND id = ?')
  const receipts = db.prepare('SELECT * FROM rollout_receipt WHERE operation_id = ? AND id = ? LIMIT 2')
  const evidence = prepareRolloutEvidence(db)
  let loaded
  for (const { operation_id: parent, id } of claims.iterate(...(scope ? [operationId, operationId] : []))) {
    if (loaded?.snapshot.operation_id !== parent) loaded = loadSnapshot(db, parent)
    const target = loaded?.targets.find(row => row.id === id)
    const saved = result.get(parent, id)
    const rows = receipts.all(parent, id)
    const [receipt] = rows
    if (!target?.watch_id || saved?.outcome !== 'success' || saved.reason !== null ||
        rows.length !== 1 || receipt.binding !== target.binding || receipt.watch_id !== target.watch_id) unavailable()
    if (!Number.isFinite(Date.parse(saved.evidence_at)) ||
        new Date(saved.evidence_at).toISOString() !== saved.evidence_at) unavailable()
    const { success } = evidence(loaded.snapshot, target, saved.evidence_at, saved.proof)
    if (!success || saved.evidence_at < success.receivedAt || receipt.request_id !== success.requestId) unavailable()
    for (const row of [saved, receipt]) {
      if (row.generation !== target.generation || row.attempt !== success.attempt ||
          row.sequence !== success.sequence || row.received_at !== success.receivedAt) unavailable()
    }
  }
}

function effectiveLease(lease, watch, now) {
  if (lease.state === 'leased' || lease.state === 'started') {
    if (now < watch.started_at || now < lease.claimedAt ||
        (lease.startedAt !== null && now < lease.startedAt)) return 'checking'
    if (now >= lease.expiresAt || now >= watch.expires_at) return lease.state === 'started' ? 'checking' : 'expired'
  }
  return lease.state === 'expired' && now < lease.expiresAt ? 'checking' : lease.state
}
export function classifyRollout(evidence, snapshot, target, now) {
  const item = { id: target.id, generation: target.generation, binding: target.binding,
    watchId: target.watch_id, outcome: null, reason: null, attempt: null, sequence: null,
    receivedAt: null, evidenceBacked: true }
  const finish = fields => Object.assign(item, fields)
  if (target.watch_id === null) return finish(target.exclusion === 'suspended'
    ? { outcome: 'unreported', reason: 'suspended' }
    : target.exclusion === 'busy' ? { outcome: 'waiting', reason: 'busy' } : { outcome: 'waiting' })
  let checked
  try {
    checked = evidence(snapshot, target, now)
  } catch (error) {
    if (error.code !== 'unavailable') throw error
    return finish({ outcome: 'checking', reason: 'evidence-mismatch', evidenceBacked: false })
  }
  const { watch, rows: leases, success } = checked
  if (success) return finish(success)
  const effective = leases.map(lease => ({ ...lease, effective: effectiveLease(lease, watch, now) }))
  const projected = timeTransition(watch, now) ?? watch
  if (projected.state === 'received') {
    return finish({ outcome: 'checking', reason: 'receipt-unmatched', attempt: leases.at(-1)?.attempt ?? null })
  }
  const uncertain = effective.find(lease => lease.effective === 'checking')
  if (uncertain) return finish({ outcome: 'checking', reason: 'attempt-checking', attempt: uncertain.attempt })
  const latest = effective.at(-1)
  if (projected.state === 'waiting') {
    if (latest?.effective === 'started') return finish({ outcome: 'in-progress', attempt: latest.attempt })
    if (latest?.effective === 'received') return finish({ outcome: 'checking', reason: 'receipt-mismatch', attempt: latest.attempt })
    return finish({ outcome: 'waiting', attempt: latest?.attempt ?? null })
  }
  if (latest?.effective === 'received') return finish({ outcome: 'checking', reason: 'receipt-mismatch', attempt: latest.attempt })
  const failed = [...effective].reverse().find(lease => lease.effective === 'expired' || lease.effective === 'closed')
  if (failed) return finish({ outcome: 'failed', reason: failed.effective === 'expired' ? 'attempt-expired' : 'attempt-closed', attempt: failed.attempt })
  const reason = projected.state === 'expired' ? 'watch-expired' : projected.state === 'cancelled' ? 'watch-cancelled' : 'watch-interrupted'
  return finish({ outcome: 'unreported', reason, attempt: latest?.attempt ?? null })
}

export function requestHash(organizationId, retry, selected) {
  return createHash('sha256').update(JSON.stringify([organizationId, retry.operationId,
    retry.parentOperationId, retry.snapshotHash, retry.actor, retry.reason, retry.createdAt,
    selected.map(row => [row.id, row.generation, row.binding, row.watch_id, row.outcome, row.reason, ...(row.proof == null ? [] : [row.proof])]),
  ])).digest('hex')
}

export function verifyRetryEvidence(db, retry, targets) {
  const parent = loadSnapshot(db, retry.parent_operation_id)
  if (!parent || parent.snapshot.snapshot_hash !== retry.parent_snapshot_hash ||
      ['organization_id', 'actor_hash', 'site_id', 'group_id', 'group_label'].some(
        key => parent.snapshot[key] !== retry[key])) unavailable()
  const evidence = prepareRolloutEvidence(db)
  const result = db.prepare('SELECT * FROM rollout_result WHERE operation_id = ? AND id = ?')
  const at = (target, time, pin) => classifyRollout((s, t) => evidence(s, t, time, pin), parent.snapshot, target, time)
  let previous = -1
  for (const row of targets) {
    const target = parent.targets.find(item => item.id === row.id)
    if (!target || target.ordinal <= previous || row.reason !== retry.reason || target.generation !== row.generation ||
        target.binding !== row.binding || target.watch_id !== row.watch_id) unavailable()
    previous = target.ordinal
    const saved = result.get(retry.parent_operation_id, row.id)
    if (!saved || saved.generation !== row.generation || !Number.isFinite(Date.parse(saved.evidence_at)) ||
        new Date(saved.evidence_at).toISOString() !== saved.evidence_at) unavailable()
    const current = at(target, saved.evidence_at, saved.proof)
    if (!current.evidenceBacked || current.outcome !== saved.outcome || current.reason !== saved.reason ||
        current.attempt !== saved.attempt || current.sequence !== saved.sequence || current.receivedAt !== saved.received_at) unavailable()
    const proof = at(target, retry.created_at, row.proof)
    if (!proof.evidenceBacked || row.outcome !== proof.outcome || row.reason !== proof.reason) unavailable()
  }
}
