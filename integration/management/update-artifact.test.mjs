import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesVerifiedUpdateArtifact } from './registry/update-artifact.mjs'
import { syntheticUpdateRoster, updateTarget } from './registry/update-preview.mjs'

test('trusted verification must match every synthetic roster artifact field', () => {
  const target = updateTarget(syntheticUpdateRoster()[0])
  const verified = {
    verified: true, signature: 'synthetic-signature-reference', checksum: 'a'.repeat(64),
    product: 'synthetic-product', brand: 'synthetic-brand',
    channel: 'synthetic', platform: 'linux', architecture: 'x64',
    profile: 'synthetic-update-profile', version: 'synthetic-version-2', build: 'synthetic-build-2',
  }
  assert.equal(matchesVerifiedUpdateArtifact(target, verified), true)
  for (const key of Object.keys(verified)) {
    const { [key]: omitted, ...missing } = verified
    assert.equal(matchesVerifiedUpdateArtifact(target, missing), false, key)
    assert.equal(matchesVerifiedUpdateArtifact(target, { ...verified, [key]: 'wrong' }), false, key)
  }
  assert.equal(matchesVerifiedUpdateArtifact(target, { ...verified, verified: false }), false)
  assert.equal(matchesVerifiedUpdateArtifact({ ...target, target: 'unknown' }, verified), false)
  assert.equal(matchesVerifiedUpdateArtifact(target, undefined), false)
})
