import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createPolicyFreshnessReader } from './registry/policy-freshness.mjs'
import { digest, policyApply, policySource } from './registry/policy-review.mjs'

const start = Date.parse('2026-12-27T00:00:00.000Z')
const hours72 = 72 * 60 * 60 * 1000
const member = { id: 'admin', issuer: 'fixture', subject: 'admin', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...member, id: 'viewer', subject: 'viewer', role: 'viewer', sites: ['north'] }
const device = { id: 'pc1', name: 'Fixture', site: 'north', fingerprint: 'a'.repeat(64), generation: 1 }

function fixture(t, { expiresAt = start + 2 * hours72, module = 'terminal', action = 'allow' } = {}) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dir = mkdtempSync(join(tmpdir(), 'rete-policy-freshness-'))
  const registry = createRegistry({
    db: join(dir, 'fleet.sqlite'), organization: { id: 'org', label: 'Fixture' },
    sites: [{ id: 'north', label: 'North' }], members: [member, viewer], devices: [device],
  })
  t.after(() => {
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const scopeRevision = registry.me(member).scopeRevision
  const manifest = {
    organizationId: 'org', source: policySource, apply: policyApply, version: 7,
    notBefore: start, expiresAt, requester: 'a'.repeat(64), draft: { module },
    targets: [{ id: device.id, generation: 1, siteId: 'north', groupId: null, proposed: action }],
  }
  const key = digest(manifest)
  const snapshot = { manifest, digest: key, audit: {
    at: start, version: 7, digest: key, requester: manifest.requester, reviewer: 'b'.repeat(64),
  } }
  let issued = snapshot
  let verified = null
  let reads = 0
  let sequence = 0
  const reader = createPolicyFreshnessReader({
    registry, readIssued: () => { reads += 1; return issued }, readVerifiedReport: () => verified,
  })
  return {
    registry, reader, scopeRevision, snapshot, reads: () => reads,
    issue: value => { issued = value },
    read: () => reader(member, device.id, scopeRevision),
    report(overrides = {}) {
      sequence += 1
      const receivedAt = new Date().toISOString()
      assert.deepEqual(registry.report(device.fingerprint, {
        id: device.id, generation: 1, sequence, os: 'linux', version: '1.0.0',
        policyObservation: { terminal: { version: 7, local: 'allow', effective: 'allow' } },
      }), { accepted: true })
      return { scopeRevision, organizationId: 'org', deviceId: device.id, generation: 1,
        version: 7, module, digest: key, sequence, receivedAt, observedAt: Date.now(),
        revocationSyncedAt: start, action, ...overrides }
    },
    verify: value => { verified = value },
  }
}

test('observes expiry and revocation independently at the PolicyStore boundary', t => {
  const f = fixture(t, { expiresAt: start + 1_000 })
  t.mock.timers.tick(hours72)
  f.verify(f.report())
  const { expiry, revocation, risk } = f.read().policyFreshness
  assert.deepEqual({ expiry, revocation, risk }, { expiry: 'retained', revocation: 'current', risk: null })

  t.mock.timers.tick(1_000)
  assert.equal(f.read().policyFreshness.expiry, 'retained')
  assert.equal(f.read().policyFreshness.revocation, 'stale')
  assert.equal(f.read().policyFreshness.risk, 'policy_denied')

  t.mock.timers.tick(1_000)
  f.verify(f.report({ revocationSyncedAt: Date.now() }))
  const result = f.read().policyFreshness
  assert.equal(result.expiry, 'stale')
  assert.equal(result.revocation, 'current')
  assert.equal(result.risk, 'policy_denied')
  assert.equal(result.applied.action, 'allow')
})

test('only authentic exact current receipts populate applied state', t => {
  const f = fixture(t)
  const report = f.report()
  const baseline = f.registry.detail(member, device.id, true)
  const { policyFreshness, ...detail } = f.read()
  assert.deepEqual(detail, baseline)
  assert.equal(policyFreshness.applied, null)
  for (const mutation of [
    { organizationId: 'other' }, { deviceId: 'pc2' }, { generation: 2 },
    { version: 6 }, { digest: 'c'.repeat(64) }, { module: 'media.mic' }, { sequence: 2 },
    { observedAt: start - 1 }, { observedAt: start + 1 }, { revocationSyncedAt: start + 1 },
    { receivedAt: '2026-12-27T00:00:00Z' },
  ]) {
    f.verify({ ...report, ...mutation })
    assert.equal(f.read().policyFreshness.applied, null, JSON.stringify(mutation))
  }
  f.verify({ ...report, revocationSyncedAt: null })
  assert.equal(f.read().policyFreshness.applied.action, 'allow')
  assert.equal(f.read().policyFreshness.revocation, 'missing')
  f.report()
  assert.equal(f.read().policyFreshness.applied, null)
  f.verify(f.report())
  t.mock.timers.tick(180_001)
  assert.equal(f.read().policyFreshness.applied, null)
  assert.equal(f.read().device.policyEvidence.terminal, null)
})

test('fails closed before policy reads for unauthorized device or session', t => {
  const f = fixture(t)
  assert.throws(() => f.reader(viewer, device.id, f.scopeRevision), { status: 403 })
  assert.throws(() => f.reader(member, device.id, '0'.repeat(64)), { status: 409 })
  assert.throws(() => f.reader(member, 'absent', f.scopeRevision), { status: 404 })
  assert.equal(f.reads(), 0)
  f.issue({ ...f.snapshot, digest: 'c'.repeat(64) })
  assert.equal(f.read().policyFreshness.issued, null)
  f.issue(null)
  assert.equal(f.read().policyFreshness.expiry, 'missing')
})

for (const [module, action] of [
  ['terminal', 'deny'], ['files.manager', 'read_only'], ['automation.mcp', 'time_limited'],
  ['clipboard.text-image', 'allow'],
]) {
  test(`staleness preserves the observed ${module} ${action}`, t => {
    const f = fixture(t, { module, action })
    t.mock.timers.tick(hours72 + 1_000)
    f.verify(f.report())
    const projection = f.read().policyFreshness
    assert.equal(projection.expiry, 'current')
    assert.equal(projection.revocation, 'stale')
    assert.equal(projection.applied.action, action)
    assert.equal(projection.risk, null)
  })
}
