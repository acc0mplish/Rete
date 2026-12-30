import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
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
const requesterRef = 'owner'
const reviewerRef = 'reviewer'
const scope = [requesterRef, reviewerRef, id, generation]
const stale = { status: 409, code: 'stale-policy-release' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-policy-audit-race-'))
  const path = join(dir, 'registry.sqlite')
  const members = [requesterRef, reviewerRef].map(id => ({
    id, issuer: 'https://synthetic.invalid', subject: id, role: 'admin', sites: [siteId],
  }))
  const registry = createRegistry({
    db: path, organization: { id: organizationId, label: 'Synthetic' }, members,
    devices: [{ id, name: id, generation, site: siteId, fingerprint }],
    sites: [{ id: siteId, label: 'Synthetic' }], syntheticDeviceAudits: true,
  })
  let at = start
  const options = {
    path, registry, organizationId, requesterRef, reviewerRef, clock: () => at,
    resolveGrant: ref => ({
      member: members.find(member => member.id === ref), organizationId,
      source: policySource, revision: 'synthetic', issuedAt: start - 1, expiresAt: start + 60_000,
    }),
  }
  const release = createPolicyRelease(options)
  const delivery = createPolicyDelivery(options)
  const intake = createPolicyAuditIntake(options)
  const db = new DatabaseSync(path)
  t.after(() => {
    for (const connection of [db, intake, delivery, release, registry]) connection.close()
    rmSync(dir, { recursive: true, force: true })
  })

  const target = () => ({ id, editVersion: registry.detail(members[0], id).device.editVersion })
  return {
    options, db,
    issue(version) {
      const { digest } = release.request(requesterRef, {
        source: policySource, apply: policyApply, version, notBefore: at, expiresAt: start + 60_000,
        restoreFrom: null, draft: { module: 'terminal', organization: 'deny', group: null, device: null,
          targets: [target()] },
      })
      release.approve(digest, requesterRef, reviewerRef)
      const { manifest } = release.publish(digest, requesterRef, reviewerRef)
      delivery.deliver(...scope, version)
      delivery.acknowledge(...scope, version, digest)
      at += 2000
      const record = makeAuditRecord(undefined, { timestamp: at / 1000 - 1, event: 2, reason: 4 })
      return { organizationId, siteId, id, generation, version, digest, issuer: manifest.requester,
        first: 1, records: [record] }
    },
    assign: () => registry.assign(members[0], { targets: [target()], changes: { group: 'Moved' } }),
    collect: batch => intake.collect(fingerprint, batch),
    auditCounts: () => ['device_audit_records', 'device_audit_tips'].map(table =>
      db.prepare('SELECT count(*) AS count FROM ' + table).get().count),
  }
}

function afterProofCommit(t, operation) {
  const exec = DatabaseSync.prototype.exec
  let ran = false
  let proofConnection
  t.mock.method(DatabaseSync.prototype, 'exec', function (sql) {
    const result = exec.call(this, sql)
    // Interleave only after the proof connection really commits, before append.
    if (!ran && sql === 'COMMIT' && this === proofConnection) {
      ran = true
      operation()
    }
    return result
  })
  const prepare = DatabaseSync.prototype.prepare
  t.mock.method(DatabaseSync.prototype, 'prepare', function (sql) {
    if (sql === 'PRAGMA main.data_version') proofConnection = this
    return prepare.call(this, sql)
  })
  return () => assert.equal(ran, true)
}

test('release committed after proof fails closed and current release can start the audit stream', t => {
  let f, current
  const raced = afterProofCommit(t, () => { current = f.issue(2) })
  f = fixture(t)
  const old = f.issue(1)
  assert.throws(() => f.collect(old), stale)
  raced()
  assert.deepEqual(f.auditCounts(), [0, 0])
  assert.throws(() => f.collect(old), stale)
  assert.deepEqual(f.collect(current), { accepted: 1, duplicate: 0 })
  assert.deepEqual(f.collect(current), { accepted: 0, duplicate: 1 })
})

test('assignment committed after proof invalidates the write and old proof cannot retry', t => {
  let f
  const raced = afterProofCommit(t, () => f.assign())
  f = fixture(t)
  const old = f.issue(1)
  assert.throws(() => f.collect(old), stale)
  raced()
  assert.deepEqual(f.auditCounts(), [0, 0])
  assert.throws(() => f.collect(old), stale)
  assert.deepEqual(f.collect(f.issue(2)), { accepted: 1, duplicate: 0 })
})

test('a writer holding the database after proof prevents append and permits a fresh retry', t => {
  let f
  const raced = afterProofCommit(t, () => f.db.exec('BEGIN IMMEDIATE'))
  f = fixture(t)
  const batch = f.issue(1)
  try {
    assert.throws(() => f.collect(batch), { status: 503, code: 'unavailable' })
    raced()
    assert.deepEqual(f.auditCounts(), [0, 0])
  } finally {
    if (f.db.isTransaction) f.db.exec('ROLLBACK')
  }
  assert.deepEqual(f.collect(batch), { accepted: 1, duplicate: 0 })
})

test('equivalent registrations and valid receipts in a different database cannot authorize an append', t => {
  const f = fixture(t)
  const other = fixture(t)
  const batch = f.issue(1)
  const otherBatch = other.issue(1)
  assert.deepEqual(batch.records, otherBatch.records)
  assert.throws(() => createPolicyAuditIntake({ ...f.options, path: other.options.path }),
    { status: 409, code: 'policy-audit-mismatch' })
  assert.deepEqual(f.auditCounts(), [0, 0])
  assert.deepEqual(other.auditCounts(), [0, 0])
})
