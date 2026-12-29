import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { parseTrustCheckpoint } from './registry/trust-rollout-config.mjs'
import { unavailable } from './tests/trust-rollout-fixture.mjs'
import { applyHostTermination, evaluateTrustRevocation } from './trust-revocation.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

const organizationId = 'org'
const first = { organizationId, revision: 3, revokedKeyId: 'a'.repeat(32) }
const latest = { organizationId, revision: 4, revokedKeyId: 'b'.repeat(32) }
const checkpoint = {
  organizationId, revision: latest.revision,
  previousKeyId: 'c'.repeat(32), targetKeyId: 'd'.repeat(32),
  retiredKeyIds: [first.revokedKeyId, latest.revokedKeyId],
}
const hosts = [{ organizationId, id: 'pc', generation: 2, connected: true }]
const context = { organizationId, checkpoint, hosts, revocation: latest }
const ack = { organizationId, deviceId: 'pc', generation: 2, revision: latest.revision }

function setup(t, prior) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-revocation-chain-'))
  const path = join(directory, 'ledger.sqlite')
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const writer = openTrustRevocationStore(path, organizationId)
  try {
    writer.record(first)
    if (prior) writer.confirm(prior)
    writer.record(latest)
  } finally {
    writer.close()
  }
  const store = openTrustRevocationStore(path, organizationId)
  t.after(() => store.close())
  return store
}

test('a trusted head cannot hide an earlier key missing from the checkpoint', t => {
  const store = setup(t)
  const partial = {
    ...context, revocation: store.latest(),
    checkpoint: { ...checkpoint, retiredKeyIds: [latest.revokedKeyId] },
  }
  for (const candidate of [
    partial,
    { ...partial, revocations: [latest] },
    { ...partial, revocations: store.revocations() },
    { ...partial, confirmations: [ack] },
  ]) {
    assert.throws(() => applyHostTermination(store, ack, candidate), unavailable)
    assert.deepEqual(store.confirmations(), [])
  }
})

test('supplied history must match every persisted identity even with full retirement evidence', t => {
  const store = setup(t)
  const extra = 'e'.repeat(32)
  const evidence = { ...checkpoint, retiredKeyIds: [...checkpoint.retiredKeyIds, extra] }
  for (const revocations of [
    [latest],
    [{ ...first, revision: 2 }, latest],
    [{ ...first, revokedKeyId: extra }, latest],
    [{ ...first, organizationId: 'other' }, latest],
    [{ ...first, revision: 1, revokedKeyId: extra }, first, latest],
  ]) {
    assert.throws(() => applyHostTermination(store, ack, {
      ...context, checkpoint: evidence, revocations,
    }), unavailable)
    assert.deepEqual(store.confirmations(), [])
  }
})

test('foreign organizations and a different key at the same revision cannot acknowledge the head', t => {
  const store = setup(t)
  const other = { ...latest, revokedKeyId: 'e'.repeat(32) }
  const stale = {
    ...context, revocation: other, revocations: [first, other],
    checkpoint: { ...checkpoint, retiredKeyIds: [...checkpoint.retiredKeyIds, other.revokedKeyId] },
  }
  assert.equal(applyHostTermination(store, ack, stale), 'stale')
  assert.equal(applyHostTermination(store, { ...ack, organizationId: 'other' }, context), 'foreign')
  assert.throws(() => applyHostTermination(store, ack, {
    ...context, checkpoint: { ...checkpoint, organizationId: 'other' },
  }), unavailable)
  assert.deepEqual(store.confirmations(), [])
})

test('only a persisted current receipt can make an acknowledgement duplicate', t => {
  const store = setup(t)
  const supplied = { ...context, confirmations: [ack] }
  assert.deepEqual(store.confirmations(), [])
  assert.equal(applyHostTermination(store, ack, supplied), 'matched')
  assert.deepEqual(store.confirmations(), [ack])
  assert.equal(applyHostTermination(store, ack, supplied), 'duplicate')
  assert.equal(applyHostTermination(store, ack, { ...context, confirmations: [] }), 'duplicate')
  assert.deepEqual(store.confirmations(), [ack])
})

test('old and conflicting receipts cannot substitute for the current host generation', t => {
  const old = { ...ack, revision: first.revision }
  const store = setup(t, old)
  const previous = { ...ack, generation: 1 }
  const earlier = { ...context, hosts: [{ ...hosts[0], generation: 1 }] }
  assert.equal(applyHostTermination(store, previous, earlier), 'matched')
  const supplied = { ...context, confirmations: [old, ack] }
  assert.equal(applyHostTermination(store, old, supplied), 'stale')
  assert.equal(applyHostTermination(store, previous, supplied), 'stale')
  assert.deepEqual(store.confirmations(), [previous, old])
  assert.equal(applyHostTermination(store, ack, supplied), 'matched')
  assert.deepEqual(store.confirmations(), [previous, old, ack])
  assert.equal(applyHostTermination(store, ack, { ...context, confirmations: [previous] }), 'duplicate')
  assert.deepEqual(store.confirmations(), [previous, old, ack])
})

test('reopened history keeps old acknowledgements separate and accepts both complete context forms', t => {
  const prior = { ...ack, revision: first.revision }
  const store = setup(t, prior)
  const full = () => ({
    ...context, checkpoint: parseTrustCheckpoint(checkpoint),
    revocations: store.revocations(), confirmations: store.confirmations(),
  })
  assert.equal(applyHostTermination(store, prior, full()), 'stale')
  assert.deepEqual(evaluateTrustRevocation(full()).pendingTermination, ['pc'])
  assert.deepEqual(store.confirmations(), [prior])
  assert.equal(applyHostTermination(store, ack, context), 'matched')
  assert.equal(applyHostTermination(store, ack, full()), 'duplicate')
  assert.equal(evaluateTrustRevocation(full()).terminationComplete, true)

  const replacement = { ...ack, generation: 3 }
  const current = { ...full(), hosts: [{ ...hosts[0], generation: replacement.generation }] }
  assert.deepEqual(evaluateTrustRevocation(current).pendingTermination, ['pc'])
  assert.equal(applyHostTermination(store, ack, current), 'stale')
  assert.equal(applyHostTermination(store, replacement, current), 'matched')
  assert.deepEqual(store.confirmations(), [prior, ack, replacement])
})
