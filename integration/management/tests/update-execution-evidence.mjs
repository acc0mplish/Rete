import { updatePreflightFixture } from './update-package-fixture.mjs'

export function trustedUpdatePreflight(confirmation, checkedAt, busy = false) {
  return () => {
    const evidence = updatePreflightFixture(confirmation, checkedAt)
    if (busy) {
      for (const target of evidence.targets) target.busy = true
    }
    return evidence
  }
}
