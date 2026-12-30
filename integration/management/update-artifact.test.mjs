import assert from 'node:assert/strict'
import test from 'node:test'
import { matchesVerifiedUpdateArtifact } from './registry/update-artifact.mjs'
import { syntheticUpdateRoster, updateTarget } from './registry/update-preview.mjs'
import { signedUpdatePackage } from './tests/update-package-fixture.mjs'

test('signed package must match every synthetic roster artifact field', () => {
  const target = updateTarget(syntheticUpdateRoster()[0])
  const artifact = signedUpdatePackage(target)
  assert.equal(matchesVerifiedUpdateArtifact(target, artifact), true)
  for (const key of Object.keys(artifact.context)) {
    const { [key]: omitted, ...missing } = artifact.context
    assert.equal(matchesVerifiedUpdateArtifact(target, { ...artifact, context: missing }), false, key)
    assert.equal(matchesVerifiedUpdateArtifact(target, {
      ...artifact, context: { ...artifact.context, [key]: 'wrong' },
    }), false, key)
  }
  const other = signedUpdatePackage(target, Buffer.from('other fixture'))
  assert.equal(matchesVerifiedUpdateArtifact(target, other), false)
  assert.equal(matchesVerifiedUpdateArtifact(target, { ...artifact, signature: other.signature }), false)
  assert.equal(matchesVerifiedUpdateArtifact(target, { verified: true, ...artifact.context }), false)
  assert.equal(matchesVerifiedUpdateArtifact({ ...target, target: 'unknown' }, artifact), false)
  assert.equal(matchesVerifiedUpdateArtifact(target, undefined), false)
})
