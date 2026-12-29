import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const otherAdmin = { ...admin, subject: 'other-org-admin' }
const candidateIds = ['approved-a', 'approved-b', 'pending', 'revoked']
const hexRevision = /^[a-f0-9]{64}$/

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-hold-'))
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return function open(organization = 'org', administrator = admin) {
    const registry = createRegistry({
      db: join(directory, organization + '.sqlite'),
      organization: { id: organization, label: organization },
      sites: [{ id: 's1', label: 'Seoul' }],
      members: [administrator, viewer],
      devices: [],
      plannedAssets: candidateIds.map(id => ({ id, site: 's1', name: id })),
      enrollmentCandidates: candidateIds.map((id, index) => ({
        id, spkiSha256: (index + 1).toString(16).repeat(64),
      })),
    })
    registries.push(registry)
    return registry
  }
}

function assertHold(registry, hold, sequence, approved = 0) {
  assert.match(hold.scopeRevision, hexRevision)
  assert.match(hold.revision, hexRevision)
  assert.deepEqual(hold, {
    scopeRevision: registry.me(admin).scopeRevision,
    revision: hold.revision,
    paused: sequence % 2 === 1,
    sequence,
    approved,
    proofs: 0,
    codes: 0,
    changedAt: sequence === 0 ? null : new Date(hold.changedAt).toISOString(),
  })
}

function reviewRequest(registry, id, action = 'approve') {
  const { revision, spkiSha256 } = registry.enrollmentReview(admin, id)
  return { action, revision, spkiSha256 }
}

function review(registry, id, action) {
  return registry.enrollmentReview(admin, id, reviewRequest(registry, id, action))
}

function changeHold(registry, action, { revision }) {
  return registry.changeEnrollmentHold(admin, { action, revision })
}

function audit(registry, action) {
  return registry.enrollmentAudit(admin, new URLSearchParams({ action })).items
}

test('enrollment hold starts with the exact response and isolates organization administrators', t => {
  const open = fixture(t)
  const registry = open()
  assert.equal(typeof registry.enrollmentHold, 'function')
  const initial = registry.enrollmentHold(admin)
  assertHold(registry, initial, 0)
  const other = open('other', otherAdmin)
  const otherInitial = other.enrollmentHold(otherAdmin)

  for (const member of [viewer, otherAdmin]) {
    assert.throws(() => registry.enrollmentHold(member))
    assert.throws(() => registry.changeEnrollmentHold(member, { action: 'pause', revision: initial.revision }))
  }
  assert.throws(() => other.enrollmentHold(admin))
  assert.deepEqual(registry.enrollmentHold(admin), initial)

  assertHold(registry, changeHold(registry, 'pause', initial), 1)
  assert.deepEqual(other.enrollmentHold(otherAdmin), otherInitial)
})

test('pause invalidates all approvals, persists across handles, and preserves permanent revocation', t => {
  const open = fixture(t)
  const registry = open()
  const observer = open()
  for (const id of ['approved-a', 'approved-b', 'revoked']) {
    assert.equal(review(registry, id).state, 'approved')
  }
  assert.equal(review(registry, 'revoked', 'revoke').state, 'revoked')
  const revokeAudit = audit(registry, 'revoke')
  assert.deepEqual(revokeAudit.map(({ id, action }) => [id, action]), [['revoked', 'revoke']])
  const oldPending = reviewRequest(observer, 'pending')
  const initial = registry.enrollmentHold(admin)
  assertHold(registry, initial, 0, 2)
  assert.deepEqual(observer.enrollmentHold(admin), {
    ...initial, scopeRevision: observer.me(admin).scopeRevision,
  })

  const paused = changeHold(registry, 'pause', initial)
  assertHold(registry, paused, 1)
  assert.notEqual(paused.revision, initial.revision)
  assert.deepEqual(observer.enrollmentHold(admin), {
    ...paused, scopeRevision: observer.me(admin).scopeRevision,
  })
  assert.throws(() => changeHold(observer, 'pause', paused))
  assert.throws(() => changeHold(observer, 'resume', initial))
  assert.throws(() => observer.enrollmentReview(admin, 'pending', oldPending))
  assert.throws(() => review(observer, 'pending'))
  assert.deepEqual(registry.enrollmentHold(admin), paused)
  for (const id of ['approved-a', 'approved-b', 'pending']) {
    assert.equal(observer.enrollmentReview(admin, id).state, 'pending')
  }
  assert.deepEqual(audit(observer, 'invalidate').map(({ id }) => id).sort(), ['approved-a', 'approved-b'])
  assert.deepEqual(audit(observer, 'revoke'), revokeAudit)

  const resumed = changeHold(observer, 'resume', paused)
  assertHold(observer, resumed, 2)
  assert.notEqual(resumed.revision, paused.revision)
  assert.notEqual(resumed.revision, initial.revision)
  assert.deepEqual(registry.enrollmentHold(admin), {
    ...resumed, scopeRevision: registry.me(admin).scopeRevision,
  })
  assert.throws(() => changeHold(registry, 'resume', resumed))
  assert.throws(() => registry.enrollmentReview(admin, 'pending', oldPending))
  for (const id of ['approved-a', 'approved-b', 'pending']) {
    assert.equal(registry.enrollmentReview(admin, id).state, 'pending')
  }
  assert.equal(registry.enrollmentReview(admin, 'revoked').state, 'revoked')
  assert.throws(() => review(registry, 'revoked'))
  assert.deepEqual(audit(registry, 'revoke'), revokeAudit)
  assert.equal(review(registry, 'pending').state, 'approved')
  assertHold(observer, observer.enrollmentHold(admin), 2, 1)
})
