import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { unavailable } from './tests/trust-rollout-fixture.mjs'
import {
  applyHostTermination, classifyHostTermination, evaluateTrustRevocation,
} from './trust-revocation.mjs'
import { openTrustRevocationStore } from './trust-revocation-store.mjs'

const key = value => value.repeat(32)
const revokedKeyId = key('a')
const revocation = { organizationId: 'org', revision: 3, revokedKeyId }
const checkpoint = {
  organizationId: 'org', revision: 3,
  previousKeyId: key('b'), targetKeyId: key('c'),
  retiredKeyIds: [revokedKeyId],
}
const hosts = [
  { organizationId: 'org', id: 'pc', generation: 1, connected: true },
  { organizationId: 'org', id: 'tablet', generation: 2, connected: true },
  { organizationId: 'org', id: 'laptop', generation: 1, connected: false },
  { organizationId: 'other', id: 'foreign', generation: 1, connected: true },
]
const ack = { organizationId: 'org', deviceId: 'pc', generation: 1, revision: 3 }

function directory(t) {
  const path = mkdtempSync(join(tmpdir(), 'rete-trust-revocation-'))
  t.after(() => rmSync(path, { recursive: true, force: true }))
  return path
}

test('revocation store is append-only, organization-bound and tamper-evident', t => {
  const path = join(directory(t), 'revocations.sqlite')
  const second = { organizationId: 'org', revision: 4, revokedKeyId: key('b') }
  const store = openTrustRevocationStore(path, 'org')
  try {
    assert.throws(() => openTrustRevocationStore(path, 'other'), /organization mismatch/)
    assert.throws(() => openTrustRevocationStore(':memory:', 'org'), /configuration/)
    assert.equal(store.record(revocation), true)
    assert.equal(store.record(revocation), false)
    assert.throws(() => store.record({ ...revocation, revokedKeyId: key('d') }), /Divergent/)
    assert.throws(() => store.record({ ...revocation, organizationId: 'other' }), /Invalid trust revocation/)
    assert.equal(store.confirm(ack), true)
    assert.equal(store.confirm(ack), false)
    assert.throws(() => store.confirm({ ...ack, organizationId: 'other' }), /Invalid host confirmation/)
    assert.throws(() => store.confirm({ ...ack, revision: 2 }), /Unknown trust revocation/)
    assert.deepEqual(store.confirmations(), [ack])
    assert.equal(store.record(second), true)
    assert.throws(() => store.record({ organizationId: 'org', revision: 2, revokedKeyId: key('e') }),
      /rollback/)
    assert.deepEqual(store.revocations(), [revocation, second])
    assert.deepEqual(store.latest(), second)
  } finally {
    store.close()
  }
  const sql = new DatabaseSync(path)
  try {
    sql.exec('PRAGMA recursive_triggers = OFF')
    for (const statement of [
      'UPDATE trust_revocation SET revision = revision + 1',
      'DELETE FROM trust_revocation',
      'INSERT OR REPLACE INTO trust_revocation SELECT * FROM trust_revocation',
      "INSERT OR REPLACE INTO trust_revocation SELECT 5, revoked_key_id FROM trust_revocation WHERE revision = 3",
      "INSERT OR REPLACE INTO trust_revocation VALUES (3, '" + key('e') + "')",
      'INSERT OR REPLACE INTO trust_host_termination (rowid, device_id, generation, revision, revoked_key_id) ' +
        'SELECT rowid, device_id, generation + 1, revision, revoked_key_id FROM trust_host_termination',
      'UPDATE trust_host_termination SET generation = generation + 1',
      'DELETE FROM trust_host_termination',
      'INSERT OR REPLACE INTO trust_host_termination SELECT * FROM trust_host_termination',
    ]) assert.throws(() => sql.exec(statement), /append-only/)
  } finally {
    sql.close()
  }
  const reopened = openTrustRevocationStore(path, 'org')
  try {
    assert.deepEqual(reopened.revocations(), [revocation, second])
    assert.deepEqual(reopened.confirmations(), [ack])
  } finally {
    reopened.close()
  }
})

test('a newer persisted revocation invalidates a previously matched context', t => {
  const store = openTrustRevocationStore(join(directory(t), 'revocations.sqlite'), 'org')
  t.after(() => store.close())
  store.record(revocation)
  const prior = { organizationId: 'org', checkpoint, revocations: store.revocations(), hosts }
  assert.equal(classifyHostTermination(ack, prior), 'matched')
  store.record({ ...revocation, revision: 4, revokedKeyId: key('b') })
  assert.equal(applyHostTermination(store, ack, prior), 'stale')
  assert.equal(applyHostTermination(store, ack, { ...prior, confirmations: [ack] }), 'stale')
  assert.throws(() => store.confirm(ack), /Unknown trust revocation/)
  assert.deepEqual(store.confirmations(), [])
})

test('revocation blocks enrollment and pending approvals while hosts lack termination proof', t => {
  const dir = mkdtempSync(join(tmpdir(), 'rete-trust-revocation-'))
  const store = openTrustRevocationStore(join(dir, 'revocations.sqlite'), 'org')
  t.after(() => {
    store.close()
    rmSync(dir, { recursive: true, force: true })
  })
  assert.equal(store.record(revocation), true)
  const context = () => ({
    organizationId: 'org', checkpoint, revocations: store.revocations(),
    hosts, confirmations: store.confirmations(),
  })
  const pending = evaluateTrustRevocation(context())
  assert.equal(pending.active, true)
  assert.deepEqual(pending.enrollment, { blocked: true })
  assert.deepEqual(pending.pendingApprovals, { blocked: true })
  assert.equal(pending.termination, 'pending-termination')
  assert.equal(pending.terminationComplete, false)
  assert.deepEqual(pending.pendingTermination, ['pc', 'tablet'])
  assert.deepEqual(pending.hosts, [
    { id: 'laptop', generation: 1, status: 'disconnected' },
    { id: 'pc', generation: 1, status: 'pending-termination' },
    { id: 'tablet', generation: 2, status: 'pending-termination' },
  ])
  assert.ok(!('rights' in pending) && !('session' in pending) && !('tokens' in pending))
  assert.equal(evaluateTrustRevocation({ ...context(), revocations: [] }).enrollment.blocked, false)

  const base = context()
  assert.equal(classifyHostTermination(undefined, base), 'missing')
  assert.equal(classifyHostTermination({}, base), 'invalid')
  assert.equal(classifyHostTermination(ack, { ...base, revocation: null }), 'no-revocation')
  assert.equal(classifyHostTermination({ ...ack, organizationId: 'other' }, base), 'foreign')
  assert.equal(classifyHostTermination({ ...ack, revision: 2 }, base), 'stale')
  assert.equal(classifyHostTermination({ ...ack, generation: 2 }, base), 'stale')
  assert.equal(classifyHostTermination({ ...ack, deviceId: 'unknown' }, base), 'stale')
  assert.equal(classifyHostTermination(ack, base), 'matched')
  assert.equal(classifyHostTermination(ack, { ...base, confirmations: [ack] }), 'duplicate')
  assert.throws(() => applyHostTermination(store, ack, { ...base, checkpoint: undefined }), unavailable)
  assert.throws(() => classifyHostTermination(ack, {
    ...base, revocation: { ...revocation, organizationId: 'other' },
  }), unavailable)
  assert.throws(() => classifyHostTermination(ack, {
    ...base, revocation: { ...revocation, revision: 2 },
  }), unavailable)
  assert.deepEqual(store.confirmations(), [])

  assert.equal(applyHostTermination(store, ack, base), 'matched')
  assert.equal(applyHostTermination(store, ack, base), 'duplicate')
  assert.equal(applyHostTermination(store, { ...ack, organizationId: 'other' }, base), 'foreign')
  assert.equal(applyHostTermination(store, { ...ack, revision: 2 }, base), 'stale')
  assert.equal(applyHostTermination(store, { ...ack, generation: 2 }, base), 'stale')
  assert.deepEqual(store.confirmations(), [ack])

  const tablet = { organizationId: 'org', deviceId: 'tablet', generation: 2, revision: 3 }
  assert.equal(applyHostTermination(store, tablet, base), 'matched')
  const complete = evaluateTrustRevocation(context())
  assert.equal(complete.termination, 'complete')
  assert.equal(complete.terminationComplete, true)
  assert.deepEqual(complete.pendingTermination, [])
  assert.deepEqual(complete.enrollment, { blocked: true })
  assert.deepEqual(complete.pendingApprovals, { blocked: true })
  assert.ok(complete.hosts.every(row => row.status !== 'pending-termination'))

  const replacement = { ...ack, generation: ack.generation + 1 }
  const reconnected = () => ({
    ...context(), hosts: hosts.map(host => host.id === ack.deviceId
      ? { ...host, generation: replacement.generation } : host),
  })
  assert.deepEqual(evaluateTrustRevocation(reconnected()).pendingTermination, ['pc'])
  assert.equal(applyHostTermination(store, ack, reconnected()), 'stale')
  assert.deepEqual(store.confirmations(), [ack, tablet])
  assert.equal(applyHostTermination(store, replacement, reconnected()), 'matched')
  assert.equal(evaluateTrustRevocation(reconnected()).termination, 'complete')
})

test('revocation evaluation fails closed for mismatched organizations and checkpoints', () => {
  const context = { organizationId: 'org', checkpoint, revocations: [revocation], hosts, confirmations: [] }
  assert.throws(() => evaluateTrustRevocation({ ...context, organizationId: 'other' }), unavailable)
  assert.throws(() => evaluateTrustRevocation({
    ...context, checkpoint: { ...checkpoint, organizationId: 'other' },
  }), unavailable)
  assert.throws(() => evaluateTrustRevocation({
    ...context, revocations: [{ ...revocation, organizationId: 'other' }],
  }), unavailable)
  assert.throws(() => evaluateTrustRevocation({
    ...context, checkpoint: { ...checkpoint, retiredKeyIds: [] },
  }), unavailable)
  assert.throws(() => evaluateTrustRevocation({
    ...context, checkpoint: { ...checkpoint, revision: 2 },
  }), unavailable)
  assert.throws(() => evaluateTrustRevocation({
    ...context, hosts: [{ ...hosts[0], organizationId: 'bad org' }],
  }), unavailable)
  assert.throws(() => evaluateTrustRevocation({
    ...context, hosts: [hosts[0], hosts[0]],
  }), unavailable)
  const staleAck = { ...ack, organizationId: 'other' }
  const result = evaluateTrustRevocation({
    ...context, confirmations: [staleAck, { ...ack, revision: 2 }],
  })
  assert.deepEqual(result.pendingTermination, ['pc', 'tablet'])
})
