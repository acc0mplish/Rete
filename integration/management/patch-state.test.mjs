import assert from 'node:assert/strict'
import { test } from 'node:test'
import { readPatchState } from './registry/patch-state.mjs'

const binding = {
  deviceId: 'fixture-device', productId: 'fixture-product', approvalRevision: 'fixture-approval',
  generation: 2, version: '1.2', observedAt: 500,
}
const evidence = {
  ...binding, failure: null, recheckRequired: false, rebootDeferred: true, activity: 'active',
}
const unknown = { failure: null, recheck: 'unknown', reboot: 'unknown', activity: 'unknown' }

test('activity neither causes nor clears a reboot deferral', () => {
  assert.deepEqual(readPatchState(evidence, binding), {
    failure: null, recheck: 'none', reboot: 'deferred', activity: 'active',
  })
  assert.deepEqual(readPatchState({
    ...evidence, activity: 'idle', failure: 'report-check-failed', recheckRequired: true, rebootDeferred: false,
  }, binding), {
    failure: 'report-check-failed', recheck: 'required', reboot: 'none', activity: 'idle',
  })
})

test('missing, stale, ambiguously shaped or external evidence is unknown', () => {
  for (const sample of [
    undefined, { ...evidence, approvalRevision: 'fixture-old' }, { ...evidence, generation: 1 },
    { ...evidence, deviceId: 'fixture-other-device' }, { ...evidence, productId: 'fixture-other-product' },
    { ...evidence, observedAt: 499 }, { ...evidence, version: '1.3' }, { ...evidence, path: 'fixture-path' },
    { ...evidence, failure: 'uncontrolled-text' }, { ...evidence, recheckRequired: undefined },
    { ...evidence, rebootDeferred: 1 }, { ...evidence, activity: 'busy' },
  ]) assert.deepEqual(readPatchState(sample, binding), unknown)
})
