import { isDeepStrictEqual } from 'node:util'

// Local roster policy for the single synthetic package. This is fixture metadata.
export function updateArtifactPolicy(target) {
  if (target.target !== 'synthetic-linux-x64') return null
  return {
    signature: target.signature,
    checksum: 'a'.repeat(64),
    product: 'synthetic-product',
    brand: 'synthetic-brand',
    channel: 'synthetic',
    platform: 'linux',
    architecture: 'x64',
    profile: target.profile,
    version: target.version,
    build: 'synthetic-build-2',
  }
}

export function matchesVerifiedUpdateArtifact(target, verification) {
  const expected = updateArtifactPolicy(target)
  return expected !== null && isDeepStrictEqual(verification, { verified: true, ...expected })
}
