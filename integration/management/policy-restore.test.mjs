import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createPolicyRelease } from './registry/policy-release.mjs'
import { policyApply, policySource } from './registry/policy-review.mjs'

const now = 10_000
const stale = { status: 409, code: 'stale-policy-release' }

function fixture(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-policy-restore-'))
  const path = join(dir, 'registry.sqlite')
  const members = ['owner', 'reviewer'].map(id => ({
    id, issuer: 'https://synthetic.invalid', subject: id, role: 'admin', sites: ['site'],
  }))
  const registry = createRegistry({
    db: path, organization: { id: 'org', label: 'Fixture' }, sites: [{ id: 'site', label: 'Fixture' }],
    devices: [{ id: 'pc1', name: 'Fixture', generation: 7, site: 'site', fingerprint: 'a'.repeat(64) }],
    members,
  })
  const grants = new Map(members.map(member => [member.id, {
    member, source: policySource, organizationId: 'org', revision: 'fixture',
    issuedAt: now - 1, expiresAt: now + 200,
  }]))
  const release = createPolicyRelease({
    path, registry, organizationId: 'org', resolveGrant: reference => grants.get(reference), clock: () => now,
  })
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    release.close()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const input = (version, action = 'deny', restoreFrom = null) => ({
    source: policySource, apply: policyApply, version, notBefore: now, expiresAt: now + 100, restoreFrom,
    draft: {
      module: 'terminal', organization: action, group: null, device: null,
      targets: [{ id: 'pc1', editVersion: registry.detail(members[0], 'pc1').device.editVersion }],
    },
  })
  const approve = body => {
    const { digest } = release.request('owner', body)
    release.approve(digest, 'owner', 'reviewer')
    return digest
  }
  const publish = digest => release.publish(digest, 'owner', 'reviewer')
  return { db, release, input, approve, publish }
}

test('restore copies historical settings under a higher version and fresh approval', t => {
  const { db, release, input, approve, publish } = fixture(t)
  const first = publish(approve(input(1)))
  const superseded = approve(input(2, 'approval_required'))
  publish(approve(input(3, 'approval_required')))
  assert.throws(() => publish(superseded), stale)
  assert.throws(() => release.request('owner', input(3, 'deny', 1)), stale)
  assert.throws(() => release.request('owner', input(4, 'approval_required', 1)), stale)
  assert.throws(() => release.request('owner', input(4, 'deny', 2)), stale)
  const restored = publish(approve(input(4, 'deny', 1)))
  assert.equal(restored.manifest.restoreFrom, 1)
  assert.equal(restored.manifest.version, 4)
  assert.equal(restored.manifest.draft.organization, 'deny')
  assert.deepEqual(restored.manifest.targets, first.manifest.targets)
  assert.deepEqual(release.snapshot('owner', 1), first)
  assert.throws(() => db.exec('UPDATE main.policy_release_snapshot SET manifest = json_object() WHERE version = 1'),
    /immutable policy release/)
  assert.throws(() => db.exec('DELETE FROM main.policy_release_audit WHERE version = 1'),
    /immutable policy release/)
})

test('failed audit rolls back the snapshot and the same live approval can retry', t => {
  const { db, release, input, approve, publish } = fixture(t)
  const key = approve(input(1))
  db.exec(`
    CREATE TRIGGER main.fail_release_audit BEFORE INSERT ON policy_release_audit
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => publish(key), { status: 503, code: 'policy-release-unavailable' })
  assert.equal(release.snapshot('owner', 1), null)
  assert.equal(db.prepare('SELECT count(*) AS n FROM main.policy_release_audit').get().n, 0)
  db.exec('DROP TRIGGER main.fail_release_audit')
  assert.equal(publish(key).audit.version, 1)
})
