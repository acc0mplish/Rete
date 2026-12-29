import { createAuditLifecycle } from './audit-lifecycle.mjs'
import { prepareExpiryEvidence } from './device-audit-expiry-evidence.mjs'
import { auditConflict } from './registry/device-audit-checkpoint.mjs'
import { prepareDeviceAuditRead } from './registry/device-audit-read.mjs'
import { prepareDeviceAuditRetention, readAuditClock } from './registry/device-audit-retention.mjs'
import { fail, isDeviceId } from './registry/validation.mjs'
import { prepareRetentionReviews, retentionTransaction } from './audit-retention-review.mjs'

const day = 86_400_000n
const same = (a, b) => a?.next === b.next && a?.head === b.head
const boundedText = value => typeof value === 'string' && value.length > 0 && value.length <= 512

function scopeKey(input) {
  const { organization, id, generation } = input ?? {}
  if (!isDeviceId(organization) || !isDeviceId(id) || !Number.isSafeInteger(generation) ||
      generation < 1) fail(400, 'invalid-audit')
  return Object.freeze({ organization, id, generation })
}

function storage(operation) {
  try {
    return operation()
  } catch (error) {
    if ([400, 403, 409, 503].includes(error?.status)) throw error
    fail(503, 'unavailable')
  }
}

export function createAuditRetentionPolicy(ledger, collector, { resolveAuthority, journalKey, now = Date.now }) {
  const lifecycle = createAuditLifecycle(ledger, collector, { now })
  const journal = prepareRetentionReviews(ledger, journalKey)
  const read = prepareDeviceAuditRead(collector)
  const evidence = prepareExpiryEvidence(ledger)
  const checkpointFor = ledger.prepare(`
    SELECT next, head FROM main.device_audit_checkpoints
    WHERE organization = $organization AND id = $id AND generation = $generation
    ORDER BY next DESC LIMIT 1
  `)
  const witnessed = ledger.prepare(`
    SELECT head FROM main.device_audit_checkpoints
    WHERE organization = $organization AND id = $id AND generation = $generation AND next = $next
  `)
  const expiryFor = ledger.prepare(`
    SELECT next, head, confirmed FROM main.device_audit_expiry_evidence
    WHERE organization = $organization AND id = $id AND generation = $generation
    ORDER BY next DESC, confirmed DESC LIMIT 1
  `)

  function authority(principal, scope) {
    let current
    try {
      const grant = resolveAuthority(principal, scope)
      if (grant?.canSweep !== true || grant.organization !== scope.organization ||
          grant.id !== scope.id || grant.generation !== scope.generation) fail(403, 'denied')
      const { revision, permissionRevision, actor, login, days } = grant
      current = { revision, permissionRevision, actor, login, days }
    } catch {
      fail(403, 'denied')
    }
    const { revision, permissionRevision, actor, login, days } = current
    if (![revision, permissionRevision, actor, login].every(boundedText) ||
        !Number.isSafeInteger(days) || days < 1) fail(403, 'denied')
    return { days, binding: journal.binding([scope, revision, permissionRevision, actor, login, days]) }
  }

  function authorize(principal, scope, token) {
    const current = authority(principal, scope)
    const scopeTag = journal.scope(scope)
    if (!boundedText(token) || journal.load(token, 'review', scopeTag) !== current.binding) fail(403, 'denied')
    return { ...current, scopeTag }
  }

  function plan(snapshot, checkpoint, days, time) {
    const cutoff = BigInt(time) - BigInt(days) * day
    let expired = 0
    for (const row of snapshot.rows) {
      if (row.receivedAt === null || BigInt(row.receivedAt) > cutoff) break
      expired++
    }
    return { time, checkpoint, before: snapshot.anchor,
      after: { next: snapshot.anchor.next + expired, head: snapshot.hashes[expired] },
      fingerprint: fingerprint(snapshot, checkpoint), expired }
  }

  function fingerprint(snapshot, checkpoint) {
    const witnessed = checkpoint.next - snapshot.anchor.next
    return journal.snapshot([snapshot.anchor, checkpoint,
      snapshot.rows.slice(0, witnessed).map(row => row.receivedAt)])
  }

  function outcomeFor(token, scopeTag) {
    const outcome = journal.load(token, 'outcome', scopeTag)
    if (outcome && journal.load(token, 'intent', scopeTag)?.expired !== outcome.expired) auditConflict()
    return outcome
  }

  function inspect(scope, checkpoint) {
    if (!checkpoint || !same(checkpointFor.get(scope), checkpoint)) auditConflict()
    return read(scope, checkpoint)
  }

  function apply(principal, scope, token, baseline) {
    return retentionTransaction(collector, () => retentionTransaction(ledger, () => {
      const { scopeTag, days } = authorize(principal, scope, token)
      const outcome = outcomeFor(token, scopeTag)
      if (outcome) return
      journal.requireIdle(scopeTag, token)
      let intent = journal.load(token, 'intent', scopeTag)
      const snapshot = inspect(scope, intent?.checkpoint ?? baseline?.checkpoint)
      if (!intent) {
        if (!same(snapshot, baseline.checkpoint)) auditConflict()
        evidence.verify(scope, snapshot, baseline.checkpoint)
        intent = plan(snapshot, baseline.checkpoint, days, readAuditClock(now))
        journal.save(token, 'intent', scopeTag, intent)
      }

      const saved = expiryFor.get(scope)
      const staged = saved?.confirmed === 0
      if (staged && !same(saved, intent.after)) auditConflict()
      if (intent.expired && same(snapshot.anchor, intent.after)) {
        if (!same(saved, intent.after)) auditConflict()
        return
      }
      if (!same(snapshot.anchor, intent.before) || fingerprint(snapshot, intent.checkpoint) !== intent.fingerprint) auditConflict()
      if (!staged) evidence.verify(scope, snapshot, intent.checkpoint)
      else if (!intent.expired) auditConflict()

      if (readAuditClock(now) < intent.time) fail(503, 'unavailable')
      const expire = prepareDeviceAuditRetention(collector, read, () => intent.time)
      const result = expire(scope, days, intent.checkpoint, (current, anchor) => {
        authorize(principal, scope, token)
        if (fingerprint(current, intent.checkpoint) !== intent.fingerprint || !same(anchor, intent.after)) auditConflict()
        if (intent.expired && !staged) {
          evidence.bind(scope, current, anchor.next, intent.checkpoint.next)
          evidence.stage(scope, anchor)
        }
      })
      if (result.expired !== intent.expired) auditConflict()
    }))
  }

  function confirm(principal, scope, token) {
    return retentionTransaction(collector, () => retentionTransaction(ledger, () => {
      const { scopeTag } = authorize(principal, scope, token)
      const outcome = outcomeFor(token, scopeTag)
      if (outcome) return Object.freeze(outcome)
      const intent = journal.load(token, 'intent', scopeTag)
      if (!intent) auditConflict()
      const checkpoint = intent.expired ? intent.checkpoint : checkpointFor.get(scope)
      const snapshot = inspect(scope, checkpoint)
      if (!intent.expired) {
        const { next, head } = intent.checkpoint
        if (checkpoint.next < next || witnessed.get({ ...scope, next })?.head !== head ||
            snapshot.hashes[next - snapshot.anchor.next] !== head ||
            !same(snapshot.anchor, intent.before) ||
            fingerprint(snapshot, intent.checkpoint) !== intent.fingerprint) auditConflict()
        if (readAuditClock(now) < intent.time) fail(503, 'unavailable')
        if (checkpoint.next !== next) evidence.verify(scope, snapshot, checkpoint)
      }
      if (!same(snapshot.anchor, intent.after)) auditConflict()
      if (intent.expired) {
        const saved = expiryFor.get(scope)
        if (!same(saved, intent.after)) auditConflict()
        if (saved.confirmed === 0) evidence.confirm(scope, intent.after)
      }
      evidence.verify(scope, snapshot, intent.checkpoint)
      authorize(principal, scope, token)
      const result = { status: 'confirmed', expired: intent.expired }
      journal.save(token, 'outcome', scopeTag, result)
      return Object.freeze(result)
    }))
  }

  return Object.freeze({
    review(principal, input) {
      return storage(() => {
        const scope = scopeKey(input)
        return journal.approve(journal.scope(scope), authority(principal, scope).binding)
      })
    },
    sweep(principal, input, token) {
      return storage(() => {
        const scope = scopeKey(input)
        const { scopeTag } = authorize(principal, scope, token)
        const result = outcomeFor(token, scopeTag)
        if (result) return Object.freeze(result)
        const intent = journal.load(token, 'intent', scopeTag)
        const baseline = intent ? null : lifecycle.verify(scope)
        // A committed zero-row intent has no collector mutation to replay.
        if (intent?.expired !== 0) apply(principal, scope, token, baseline)
        return confirm(principal, scope, token)
      })
    },
    outcome(principal, input, token) {
      return storage(() => {
        const scope = scopeKey(input)
        const { scopeTag } = authorize(principal, scope, token)
        return Object.freeze(outcomeFor(token, scopeTag))
      })
    },
  })
}
