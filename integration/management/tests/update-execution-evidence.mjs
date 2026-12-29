import { updateArtifactPolicy } from '../registry/update-artifact.mjs'

export function trustedUpdatePreflight(confirmation, checkedAt) {
  return {
    attemptId: confirmation.id,
    checkedAt,
    targets: confirmation.targets.map(target => ({
      id: target.id,
      generation: target.generation,
      busy: false,
      verification: { verified: true, ...updateArtifactPolicy(target) },
    })),
  }
}
