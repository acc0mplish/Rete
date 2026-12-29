import { randomUUID } from 'node:crypto'
import { createInstallationLifecycle } from './installation-lifecycle.mjs'
import { installationScopeAllows } from './installation-retirement.mjs'
import { isOperationId } from './receipts.mjs'
import { fail } from './validation.mjs'

const denied = () => fail(403, 'installation-access-denied')

// The trusted synthetic caller supplies an idle connection to the same file as registry.
export function createInstallationAccess(db, registry, organizationId) {
  const lifecycle = createInstallationLifecycle(db, organizationId)
  const version = db.prepare('PRAGMA main.data_version')
  const tickets = new WeakMap()

  function inspect(candidate, expectedState) {
    const { access, target, member, fingerprint, claim, enrollmentSequence,
      revision, operationId, controlRevision, lease } = candidate
    const lifecycleView = lifecycle.read(access, target)
    if (lifecycleView.state !== 'installed' || lifecycleView.revision !== revision ||
        lifecycleView.enrollment.sequence !== enrollmentSequence) denied()

    const readiness = registry.reportReadiness(fingerprint, {
      id: claim.id, generation: claim.generation, localSequence: claim.sequence,
    })
    if (readiness.state !== 'ahead' || readiness.collectionOutage) denied()

    const view = registry.reportWatch(member, claim.id, undefined, true)
    if (view.generation !== claim.generation || view.watch?.operationId !== operationId ||
        view.watch.state !== 'waiting' ||
        (controlRevision !== undefined && view.revision !== controlRevision)) denied()

    if (expectedState !== undefined) {
      const attempt = view.attempts.at(-1)
      if (attempt?.state !== expectedState || attempt.attempt !== lease.attempt ||
          attempt.sequence !== claim.sequence || attempt.expiresAt !== lease.expiresAt) denied()
      return { ...attempt, watchExpiresAt: view.watch.expiresAt }
    }
    return view.revision
  }

  function fenced(check, finish) {
    const before = version.get().data_version
    const evidence = check()
    db.exec('BEGIN IMMEDIATE')
    try {
      if (version.get().data_version !== before) denied()
      return finish(evidence)
    } finally {
      db.exec('ROLLBACK')
    }
  }

  function requireScope({ access, target, scopeExpiry }) {
    if (!installationScopeAllows(access, organizationId, target.siteId) ||
        access.expiresAt !== scopeExpiry) denied()
  }

  function requireFresh(attempt, candidate) {
    requireScope(candidate)
    const now = new Date().toISOString()
    if (now < (attempt.startedAt ?? attempt.claimedAt) ||
        now >= attempt.expiresAt || now >= attempt.watchExpiresAt) denied()
  }

  return {
    verify({ access, target, member, fingerprint, enrollmentSequence, revision, operationId, sequence }) {
      if (!isOperationId(operationId)) denied()
      const claim = {
        action: 'claim', id: target.deviceId, generation: target.generation,
        requestId: randomUUID(), sequence,
      }
      const candidate = {
        access, target: { ...target }, member, fingerprint, claim, enrollmentSequence, revision, operationId,
        scopeExpiry: access?.expiresAt,
      }
      candidate.controlRevision = fenced(() => inspect(candidate), value => {
        requireScope(candidate)
        return value
      })
      const lease = registry.reportLease(fingerprint, claim)
      if (lease.state !== 'leased' || lease.operationId !== operationId) denied()
      candidate.lease = lease
      return fenced(() => inspect(candidate, 'leased'), attempt => {
        requireFresh(attempt, candidate)
        const ticket = Object.freeze({})
        tickets.set(ticket, candidate)
        return ticket
      })
    },

    dispatch(ticket, recordLocalEffect) {
      const candidate = tickets.get(ticket)
      if (!candidate) denied()
      tickets.delete(ticket)
      fenced(() => inspect(candidate, 'leased'), attempt => requireFresh(attempt, candidate))
      const { fingerprint, claim, lease, operationId } = candidate
      const started = registry.reportLease(fingerprint, {
        ...claim, action: 'start', operationId, attempt: lease.attempt,
      })
      if (started.state !== 'started' || started.operationId !== operationId ||
          started.attempt !== lease.attempt || started.expiresAt !== lease.expiresAt) denied()
      return fenced(() => inspect(candidate, 'started'), attempt => {
        requireFresh(attempt, candidate)
        return recordLocalEffect(Object.freeze({
          deviceId: claim.id, generation: claim.generation, operationId, attempt: lease.attempt,
        }))
      })
    },
  }
}
