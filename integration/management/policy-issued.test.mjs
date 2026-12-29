import assert from 'node:assert/strict'
import test from 'node:test'
import { createPolicyIssued, requireIssuedFields } from './registry/policy-issued.mjs'

const invalid = { status: 400, code: 'invalid-policy-issued' }

test('local issued command fields are exact, own data properties', () => {
  const command = Object.assign(Object.create(null), { deviceId: 'pc1' })
  assert.doesNotThrow(() => requireIssuedFields(command, ['deviceId']))
  assert.doesNotThrow(() => requireIssuedFields({}, []))

  for (const value of [
    null, [], {}, { deviceId: 'pc1', generation: 7 }, Object.create({ deviceId: 'pc1' }),
    { deviceId: 'pc1', [Symbol()]: 'extra' },
    { get deviceId() { assert.fail('command invoked a getter') } },
  ]) {
    assert.throws(() => requireIssuedFields(value, ['deviceId']), invalid)
  }
})

test('local controller requires a trusted login resolver at construction', () => {
  assert.throws(() => createPolicyIssued({}), {
    name: 'TypeError', message: 'Expected a live login resolver',
  })
})
