import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createPolicyRelease } from './registry/policy-release.mjs'
import { digest, policyApply, policySource } from './registry/policy-review.mjs'

const start = 2_000_000
const issuer = 'https://synthetic.invalid'
const owner = { id: 'requester', issuer, subject: 'fixture-owner-subject', role: 'admin', sites: ['site'] }
const reviewer = { ...owner, id: 'reviewer', subject: 'fixture-reviewer-subject' }
const viewer = { ...owner, id: 'viewer', subject: 'fixture-viewer-subject', role: 'viewer' }
const ownerLogin = 'fixture-owner-login-token'
const reviewerLogin = 'fixture-reviewer-login-token'
const stale = { status: 409, code: 'stale-policy-release' }
const forbidden = { status: 403, code: 'invalid-policy-proof' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-release-'))
  const path = join(directory, 'registry.sqlite')
  const device = { id: 'pc1', name: 'Fixture', site: 'site', generation: 1, fingerprint: 'a'.repeat(64) }
  const config = {
    db: path, organization: { id: 'org', label: 'Fixture' }, sites: [{ id: 'site', label: 'Fixture' }],
    devices: [device], members: [owner, reviewer, viewer],
  }
  let registry = createRegistry(config)
  let time = start
  const grant = member => ({
    member, source: policySource, organizationId: 'org', revision: 'fixture-private-revision',
    issuedAt: start - 10, expiresAt: start + 1000,
  })
  const grants = new Map([
    [ownerLogin, grant(owner)], [reviewerLogin, grant(reviewer)], ['second-login', grant(owner)],
  ])
  let resolveGrant = key => grants.get(key)
  const open = () => createPolicyRelease({
    path, registry, organizationId: 'org', resolveGrant: key => resolveGrant(key), clock: () => time,
  })
  let release = open()
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    release.close()
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const target = () => ({ id: device.id, editVersion: registry.detail(owner, device.id).device.editVersion })
  const input = (version = 1, action = 'deny') => ({
    source: policySource, apply: policyApply, version, notBefore: start, expiresAt: start + 500, restoreFrom: null,
    draft: { module: 'terminal', organization: action, group: null, device: null, targets: [target()] },
  })
  return {
    get release() { return release },
    db, input, grants, grant, device, time: next => { time = next },
    resolve: resolver => { resolveGrant = resolver },
    move: () => registry.assign(owner, { targets: [target()], changes: { group: 'New group' } }),
    preview: draft => registry.previewPolicy(owner, draft),
    reloadRegistry() {
      release.close()
      registry.close()
      registry = createRegistry(config)
      release = open()
    },
    reloadRelease() {
      release.close()
      release = open()
    },
  }
}

test('publication binds approved content, target, version, mode and time and reloads without grant material', t => {
  const f = fixture(t)
  const input = f.input()
  const preview = f.preview(input.draft)
  const request = f.release.request(ownerLogin, input)
  assert.equal(request.manifest.targets[0].proposed, preview.items[0].proposed)
  for (const change of [
    { version: 2 }, { apply: 'dispatch' }, { notBefore: start + 1 }, { expiresAt: start + 501 },
    { targets: [{ ...request.manifest.targets[0], generation: 2 }] },
    { draft: { ...input.draft, organization: 'allow' } },
  ]) {
    assert.throws(() => f.release.approve(digest({ ...request.manifest, ...change }), ownerLogin, reviewerLogin),
      { status: 404, code: 'policy-release-not-found' })
  }
  assert.throws(() => f.release.publish(request.digest, ownerLogin, reviewerLogin), stale)
  f.release.approve(request.digest, ownerLogin, reviewerLogin)
  input.draft.organization = 'allow'
  request.manifest.targets[0].generation = 8
  f.reloadRelease()
  const registryTables = f.db.prepare(`
    SELECT name FROM main.sqlite_schema WHERE type = 'table'
      AND name NOT GLOB 'sqlite_*' AND name NOT GLOB 'policy_release_*' ORDER BY name
  `).all()
  const registryState = () => registryTables.map(({ name }) =>
    f.db.prepare(`SELECT * FROM main."${name.replaceAll('"', '""')}"`).all())
  const before = registryState()
  const result = f.release.publish(request.digest, ownerLogin, reviewerLogin)
  assert.equal(result.manifest.targets[0].generation, 1)
  assert.equal(result.manifest.draft.organization, 'deny')
  assert.equal(result.audit.digest, request.digest)
  assert.deepEqual(registryState(), before)
  assert.throws(() => f.release.publish(request.digest, ownerLogin, reviewerLogin), stale)

  const stored = JSON.stringify([
    result, ...['request', 'approval', 'snapshot', 'audit'].map(table =>
      f.db.prepare(`SELECT * FROM main.policy_release_${table}`).all()),
  ])
  for (const secret of [issuer, owner.subject, reviewer.subject, ownerLogin, reviewerLogin,
    f.grant(owner).revision, f.device.fingerprint]) assert.equal(stored.includes(secret), false)
  f.reloadRegistry()
  assert.deepEqual(f.release.snapshot(ownerLogin, 1), result)
})

test('current source, organization and independent issuer/subject are required', t => {
  const f = fixture(t)
  assert.throws(() => f.release.request(ownerLogin, { ...f.input(), source: 'remote-session' }),
    { status: 400, code: 'invalid-policy-release' })
  const { digest: key } = f.release.request(ownerLogin, f.input())
  assert.throws(() => f.release.approve(key, ownerLogin, 'second-login'),
    { status: 403, code: 'independent-policy-review-required' })
  for (const change of [
    { source: 'remote-session' }, { organizationId: 'other-org' },
    { member: { ...viewer, role: 'admin' } },
  ]) {
    f.grants.set(reviewerLogin, { ...f.grant(reviewer), ...change })
    assert.throws(() => f.release.approve(key, ownerLogin, reviewerLogin), forbidden)
  }
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM main.policy_release_approval').get().n, 0)
})

test('publish checks the live grant again after checking targets', t => {
  const f = fixture(t)
  const { digest: key } = f.release.request(ownerLogin, f.input())
  f.release.approve(key, ownerLogin, reviewerLogin)
  let reads = 0
  f.resolve(reference => {
    if (reference === reviewerLogin && ++reads === 2) return f.grant(viewer)
    return f.grants.get(reference)
  })
  assert.throws(() => f.release.publish(key, ownerLogin, reviewerLogin), forbidden)
  assert.equal(f.release.snapshot(ownerLogin, 1), null)
  f.resolve(key => f.grants.get(key))
  f.grants.set(reviewerLogin, { ...f.grant(reviewer), revision: 'new-login' })
  assert.throws(() => f.release.publish(key, ownerLogin, reviewerLogin), stale)
  f.grants.set(reviewerLogin, { ...f.grant(reviewer), expiresAt: start })
  assert.throws(() => f.release.publish(key, ownerLogin, reviewerLogin), forbidden)
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM main.policy_release_audit').get().n, 0)
})

test('target drift and registry scope reload invalidate pending approvals', t => {
  const f = fixture(t)
  const { digest: moved } = f.release.request(ownerLogin, f.input())
  f.release.approve(moved, ownerLogin, reviewerLogin)
  f.move()
  assert.throws(() => f.release.publish(moved, ownerLogin, reviewerLogin), { code: 'stale-preview' })
  const { digest: restarted } = f.release.request(ownerLogin, f.input())
  f.release.approve(restarted, ownerLogin, reviewerLogin)
  f.reloadRegistry()
  assert.throws(() => f.release.publish(restarted, ownerLogin, reviewerLogin), stale)
  assert.equal(f.release.snapshot(ownerLogin, 1), null)
})

test('apply window is inclusive at start and exclusive at expiry', t => {
  const f = fixture(t)
  const input = { ...f.input(), notBefore: start + 10, expiresAt: start + 20 }
  const { digest: key } = f.release.request(ownerLogin, input)
  f.release.approve(key, ownerLogin, reviewerLogin)
  assert.throws(() => f.release.publish(key, ownerLogin, reviewerLogin), stale)
  f.time(start + 20)
  assert.throws(() => f.release.publish(key, ownerLogin, reviewerLogin), stale)
  assert.equal(f.release.snapshot(ownerLogin, 1), null)
})
