import { createRolloutAdmission } from './rollout-admission.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { createRolloutRetain, defaultTransact, loadSnapshot } from './rollout-retain.mjs'
import { createRolloutResults } from './rollout-results.mjs'
import { classifyRollout, prepareRolloutEvidence } from './rollout-evidence.mjs'
import { createRolloutRetry, loadRetry } from './rollout-retry.mjs'
import { fail } from './validation.mjs'

const stale = () => fail(409, 'stale-rollout-review')
const identity = ({ id, generation }) => ({ id, generation })
const attemptsMatch = (row, target, reason) => row?.evidenceBacked && row.outcome === 'failed' &&
  row.generation === target.generation && row.reason === reason && row.attempt === target.attempt

// Resolve the current authenticated access on each operation, inside the transaction.
export function createRolloutReview({ db, organizationId, getAccess }) {
  const options = { db, organizationId, transact: operation => operation() }
  const retain = createRolloutRetain(options)
  const results = createRolloutResults(options)
  const retry = createRolloutRetry(options)
  const current = db.prepare(`SELECT i.generation, a.binding, a.site FROM installation AS i
    JOIN assignment AS a ON a.id = i.id AND a.generation = i.generation
    WHERE i.id = ? AND i.active = 1`)
  function authorized(operationId) {
    const access = getAccess()
    if (!access?.admin) fail(403, 'forbidden')
    const original = retain.read(access, operationId)
    const owner = loadSnapshot(db, operationId).snapshot.actor_hash === actorHash(access.configured)
    const targets = original.targets.map(target => {
      const active = current.get(target.id)
      const registration = !active || active.generation !== target.generation ? 'replaced'
        : active.binding !== target.binding || active.site !== original.siteId ? 'scope-changed' : 'current'
      return { ...identity(target), registration }
    })
    const block = !owner ? 'actor-changed'
      : targets.some(row => row.registration !== 'current') ? 'registration-changed' : null
    return { access, original, targets, block }
  }
  return {
    executeSynthetic: createRolloutAdmission({ db, organizationId, getAccess }),
    read(operationId, asOf) {
      return defaultTransact(db, () => {
        const { access, original, targets, block } = authorized(operationId)
        const { counts, unbacked, items, admissions, asOf: evaluatedAt } = results.read(access, operationId, asOf)
        const { retries } = retry.history(access, operationId)
        return {
          operationId, siteId: original.siteId, group: original.group, cutoffAt: original.cutoffAt,
          snapshotHash: original.snapshotHash, targetCount: original.targetCount,
          principalId: access.configured.id, scopeRevision: access.revision, asOf: evaluatedAt,
          block, counts, unbacked, admissions,
          targets: targets.map((target, index) => {
            const { outcome, reason, attempt, sequence, receivedAt, evidenceBacked } = items[index]
            return { ...target, outcome, reason, attempt, sequence, receivedAt, evidenceBacked }
          }),
          retries: retries.map(({ operationId, reason, createdAt, targets }) =>
            ({ operationId, reason, createdAt, targets: targets.map(identity) })),
        }
      })
    },
    confirm(operationId, request) {
      return defaultTransact(db, () => {
        const { access, original, block } = authorized(operationId)
        if (block || request?.principalId !== access.configured.id ||
            request.scopeRevision !== access.revision || request.snapshotHash !== original.snapshotHash) stale()
        const { operationId: retryId, reason, targets } = request
        if (!isOperationId(retryId) || retryId === operationId ||
            typeof reason !== 'string' || !/^[a-z][a-z-]{0,63}$/.test(reason) ||
            !Array.isArray(targets) || targets.length < 1 || targets.length > original.targetCount ||
            Array.from(targets).some(target => !target || typeof target.id !== 'string' ||
              !Number.isSafeInteger(target.generation) || !Number.isInteger(target.attempt))) stale()

        const previous = loadRetry(db, retryId)
        const body = { operationId: retryId, snapshotHash: original.snapshotHash, reason, targets: targets.map(identity) }
        if (previous) {
          if (previous.retry.parent_operation_id !== operationId || previous.targets.length !== targets.length) stale()
          const { snapshot, targets: originals } = loadSnapshot(db, operationId)
          const evidence = prepareRolloutEvidence(db)
          const at = previous.retry.created_at
          for (const [index, saved] of previous.targets.entries()) {
            const target = targets[index]
            if (saved.id !== target.id || saved.outcome !== 'failed') stale()
            const originalTarget = originals.find(row => row.id === saved.id)
            const historical = classifyRollout((s, t) => evidence(s, t, at, saved.proof), snapshot, originalTarget, at)
            if (!attemptsMatch(historical, target, reason)) stale()
          }
        } else {
          const fresh = results.read(access, operationId)
          const items = new Map(fresh.items.map(item => [item.id, item]))
          if (!targets.every(target => attemptsMatch(items.get(target.id), target, reason))) stale()
        }
        const receipt = retry.retry(access, operationId, body)
        if (receipt.targets.some(row => row.outcome !== 'failed')) stale()
        return { operationId: receipt.operationId, reason: receipt.reason, createdAt: receipt.createdAt,
          targets: receipt.targets.map(identity) }
      })
    },
  }
}
