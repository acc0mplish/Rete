import { matchesVerifiedUpdateArtifact } from './update-artifact.mjs'
import { updateRowsById } from './update-preview.mjs'

export function decideUpdateStage(stage, summary) {
  const { counts, outcomes, evidenceValid } = summary
  if (!evidenceValid || counts.unknown || counts.held || counts.canceled) return 'stop'
  if (stage === 1) {
    const firstStart = Math.min(...outcomes.map(row => row.startedAt))
    return outcomes.length === 5 && counts.success === 5 &&
      outcomes.every(row => row.observedAt - firstStart <= 15 * 60_000) ? 'expand' : 'stop'
  }
  const size = [20, 40, 47][stage - 2]
  if (outcomes.length !== size || counts.success + counts.failure !== size ||
      counts.success * 100 <= 95 * size || counts.failure * 100 >= 5 * size) return 'stop'
  return stage === 4 ? 'complete' : 'expand'
}

// Consume one fresh observation at a time inside the cutoff transaction.
export function evaluateUpdateTargets(confirmation, source, now, matches, summary) {
  const targets = new Map(confirmation.targets.map(target => [target.id, target]))
  const counts = { ...summary.counts }
  let evidenceValid = summary.evidenceValid
  const targetDecisions = []
  const outcomes = summary.outcomes.map(outcome => {
    const target = targets.get(outcome.id)
    let decision = 'reject'
    try {
      const evidence = source.readTarget({
        attemptId: confirmation.id, checkedAt: now, targets: [target.id],
      })
      const row = updateRowsById(evidence?.targets, [target], true)?.get(target.id)
      const busy = row?.busy
      if (evidence?.attemptId === confirmation.id && evidence.checkedAt === now &&
          row?.generation === target.generation && typeof busy === 'boolean' &&
          matchesVerifiedUpdateArtifact(target, row.artifact) && matches(evidence.live)) {
        decision = busy ? 'defer' : 'idle'
      }
    } catch {
      // Unavailable evidence cannot authorize an idle decision.
    }
    targetDecisions.push({ id: outcome.id, decision })
    if (decision !== 'defer') return outcome
    if (!summary.evidenceValid || outcome.startedAt !== null ||
        (outcome.status !== 'unknown' && outcome.status !== 'held')) {
      evidenceValid = false
      return outcome
    }
    if (outcome.status === 'held') return outcome
    counts.unknown--
    counts.held++
    return { ...outcome, status: 'held',
      ...(outcome.observedAt === null ? {} : { reportedStatus: outcome.status }) }
  })
  return {
    summary: { counts, outcomes, evidenceValid }, targetDecisions,
    bindingValid: targetDecisions.length === confirmation.targets.length &&
      targetDecisions.every(row => row.decision !== 'reject'),
  }
}
