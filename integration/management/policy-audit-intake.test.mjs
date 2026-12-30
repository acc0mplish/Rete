import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createPolicyAuditIntake } from './registry/policy-audit-intake.mjs'
import { createPolicyDelivery } from './registry/policy-delivery.mjs'
import { createPolicyRelease } from './registry/policy-release.mjs'
import { policyApply, policySource } from './registry/policy-review.mjs'

const start = 1_700_000_000_000
const organizationId = 'org'
const siteId = 'site'
const id = 'pc1'
const generation = 7
const fingerprint = '1'.repeat(64)
const otherFingerprint = '2'.repeat(64)
const requesterRef = 'owner'
const reviewerRef = 'reviewer'
const scope = [requesterRef, reviewerRef, id, generation]
const mismatch = { status: 409, code: 'policy-audit-mismatch' }
const stale = { status: 409, code: 'stale-policy-release' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-policy-audit-'))
  const path = join(dir, 'registry.sqlite')
  const members = [requesterRef, reviewerRef].map(id => ({
    id, issuer: 'https://synthetic.invalid', subject: id, role: 'admin', sites: [siteId, 'other'],
  }))
  const original = { id, name: id, generation, site: siteId, fingerprint }
  const other = { id: 'pc2', name: 'pc2', generation, site: 'other', fingerprint: otherFingerprint }
  let devices = [original, other]
  let at = start
  let registry, release, delivery, intake
  const config = {
    db: path, organization: { id: organizationId, label: 'Synthetic' }, members,
    sites: [siteId, 'other'].map(id => ({ id, label: id })), syntheticDeviceAudits: true,
  }
  const grants = new Map(members.map(member => [member.id, {
    member, source: policySource, organizationId, revision: 'synthetic',
    issuedAt: start - 1000, expiresAt: start + 100_000,
  }]))
  const resolveGrant = ref => grants.get(ref)
  function close() {
    intake?.close()
    delivery?.close()
    release?.close()
    registry?.close()
  }
  function open() {
    registry = createRegistry({ ...config, devices })
    const options = { path, registry, organizationId, resolveGrant, clock: () => at }
    release = createPolicyRelease(options)
    delivery = createPolicyDelivery(options)
    intake = createPolicyAuditIntake({ ...options, requesterRef, reviewerRef })
  }
  t.after(() => {
    try {
      close()
    } finally {
      rmSync(dir, { recursive: true, force: true })
    }
  })
  open()
  return {
    issue(action, version = 1) {
      const { editVersion } = registry.detail(members[0], id).device
      const { digest } = release.request(requesterRef, {
        source: policySource, apply: policyApply, version, notBefore: at, expiresAt: start + 60_000,
        restoreFrom: null, draft: { module: 'terminal', organization: action, group: null, device: null,
          targets: [{ id, editVersion }] },
      })
      release.approve(digest, requesterRef, reviewerRef)
      const { manifest } = release.publish(digest, requesterRef, reviewerRef)
      delivery.deliver(...scope, version)
      return { organizationId, siteId, id, generation, version, digest, issuer: manifest.requester }
    },
    acknowledge({ version, digest }) {
      delivery.acknowledge(...scope, version, digest)
      at += 2000
    },
    collect: (policy, records, first = 1, peer = fingerprint) =>
      intake.collect(peer, { ...policy, first, records }),
    replaceIssuer() {
      const grant = grants.get(requesterRef)
      grants.set(requesterRef, { ...grant, member: { ...grant.member, issuer: 'https://other.invalid' } })
    },
    restart(replacement = original) {
      close()
      devices = [replacement, other]
      open()
    },
  }
}

const applied = (previous, overrides) => makeAuditRecord(previous, {
  timestamp: start / 1000 + 1, event: 3, module: 'policy.org',
  peer: '0'.repeat(32), session: '0'.repeat(32), ...overrides,
})
const denied = (previous, overrides) => makeAuditRecord(previous, {
  timestamp: start / 1000 + 1, event: 2, reason: 4, ...overrides,
})

test('requires a saved receipt and persists canonical audit sequence across restart', t => {
  const f = fixture(t)
  const policy = f.issue('allow')
  const first = applied()
  const next = applied(first.hash)
  assert.throws(() => f.collect(policy, [first]), mismatch)
  f.acknowledge(policy)
  assert.throws(() => f.collect(policy, [next], 2), { status: 409, code: 'audit-gap' })
  assert.deepEqual(f.collect(policy, [first]), { accepted: 1, duplicate: 0 })
  f.restart()
  assert.deepEqual(f.collect(policy, [first]), { accepted: 0, duplicate: 1 })
  assert.throws(() => f.collect(policy, [applied(undefined, { timestamp: first.timestamp + 1 })]),
    { status: 409, code: 'audit-conflict' })
  assert.deepEqual(f.collect(policy, [first, next]), { accepted: 1, duplicate: 1 })
})

test('checks denial against the released module and minimally returns counts', t => {
  const f = fixture(t)
  const policy = f.issue('deny')
  f.acknowledge(policy)
  for (const record of [applied(), denied(undefined, { module: 'files.manager' }),
    denied(undefined, { reason: 1 }), denied(undefined, { timestamp: start / 1000 })]) {
    assert.throws(() => f.collect(policy, [record]), mismatch)
  }
  assert.throws(() => f.collect(policy, [{ ...denied(), metadata: 'synthetic' }]),
    { status: 400, code: 'invalid-audit' })
  assert.deepEqual(f.collect(policy, [denied()]), { accepted: 1, duplicate: 0 })

  const newer = f.issue('deny', 2)
  f.acknowledge(newer)
  assert.throws(() => f.collect(policy, [denied()]), stale)
  assert.throws(() => f.collect(newer, [denied()]), mismatch)
})

test('rejects wrong issuer, release digest, organization, site, device and certificate', t => {
  const f = fixture(t)
  const policy = f.issue('allow')
  f.acknowledge(policy)
  for (const overrides of [{ issuer: 'a'.repeat(64) }, { digest: 'b'.repeat(64) },
    { organizationId: 'elsewhere' }, { siteId: 'other' }, { id: 'pc2', siteId: 'other' }]) {
    assert.throws(() => f.collect({ ...policy, ...overrides }, [applied()]), mismatch)
  }
  assert.throws(() => f.collect(policy, [applied()], 1, otherFingerprint),
    { status: 403, code: 'forbidden' })
  assert.deepEqual(f.collect(policy, [applied()]), { accepted: 1, duplicate: 0 })
  f.replaceIssuer()
  assert.throws(() => f.collect(policy, [applied()]), { status: 403, code: 'no-membership' })
})

test('rejects prior receipt after re-enrollment and a claim for the new generation', t => {
  const f = fixture(t)
  const policy = f.issue('allow')
  f.acknowledge(policy)
  f.restart({ id, name: id, generation: generation + 1, site: siteId, fingerprint: '3'.repeat(64) })
  assert.throws(() => f.collect(policy, [applied()]), stale)
  assert.throws(() => f.collect({ ...policy, generation: generation + 1 }, [applied()], 1, '3'.repeat(64)),
    mismatch)
})

test('does not infer a decision from an approval-required release', t => {
  const f = fixture(t)
  const policy = f.issue('approval_required')
  f.acknowledge(policy)
  assert.throws(() => f.collect(policy, [applied()]), mismatch)
  assert.throws(() => f.collect(policy, [denied()]), mismatch)
})
