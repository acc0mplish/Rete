import { matchesVerifiedUpdateArtifact } from './update-artifact.mjs'
import { updateRowsById } from './update-preview.mjs'

export function matchesUpdatePreflight(confirmation, readPreflight, now) {
  if (typeof readPreflight !== 'function') return false
  try {
    const request = {
      attemptId: confirmation.id,
      checkedAt: now,
      targets: confirmation.targets.map(({ id }) => id),
    }
    const evidence = readPreflight(request)
    if (evidence?.attemptId !== confirmation.id || evidence.checkedAt !== now) return false
    const rows = updateRowsById(evidence.targets, confirmation.targets, true)
    return Boolean(rows && confirmation.targets.every(target => {
      const row = rows.get(target.id)
      return row.generation === target.generation && row.busy === false &&
        matchesVerifiedUpdateArtifact(target, row.artifact)
    }))
  } catch {
    return false
  }
}
