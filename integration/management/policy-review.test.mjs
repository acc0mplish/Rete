import assert from 'node:assert/strict'
import test from 'node:test'
import { policyApply, policySource, releaseInput } from './registry/policy-review.mjs'

const editVersion = 'a'.repeat(64)
const draft = {
  module: 'clipboard.text-image', organization: 'deny', group: null, device: null,
  targets: [{ id: 'pc2', editVersion }, { id: 'pc1', editVersion }],
}
const input = {
  source: policySource, apply: policyApply, version: 2, notBefore: 100, expiresAt: 200, restoreFrom: null, draft,
}
const invalid = { status: 400, code: 'invalid-policy-release' }

test('manifest input projects fixed fields and orders targets without aliasing the caller', () => {
  const value = releaseInput(input, 100)
  assert.deepEqual(value.draft.targets.map(target => target.id), ['pc1', 'pc2'])
  assert.equal(input.draft.targets[0].id, 'pc2')
  value.draft.targets[0].editVersion = 'changed'
  assert.equal(input.draft.targets[1].editVersion, editVersion)
})

test('manifest input rejects unsupported apply modes, invalid timing and payload extras', () => {
  for (const change of [
    { apply: 'live' }, { source: 'remote-session' }, { notBefore: 200 }, { expiresAt: 100 },
    { expiresAt: Infinity }, { version: 1.1 }, { restoreFrom: 2 }, { token: 'fixture-token' },
    { draft: { ...draft, targets: [{ id: 'pc1', editVersion, credential: 'fixture-token' }] } },
    { draft: { ...draft, group: { id: editVersion, action: 'deny', secret: 'fixture-secret' } } },
  ]) assert.throws(() => releaseInput({ ...input, ...change }, 100), invalid)
})
