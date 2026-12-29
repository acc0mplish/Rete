import assert from 'node:assert/strict'
import { test } from 'node:test'
import { DatabaseSync } from 'node:sqlite'
import { createSupportAssignment } from './registry/support-assignment.mjs'
import { admin, device, fixture, start, viewer } from './tests/relay-alerts-fixture.mjs'

function assignmentFixture(t) {
  const original = device(1)
  const fleet = fixture(t, [original])
  const operator = { ...admin }
  const host = { id: 'host', issuer: 'synthetic', subject: 'host' }
  const user = { id: 'user', issuer: 'synthetic', subject: 'user' }
  const binding = fleet.binding(original)
  const targets = new Map([[binding, { host, user, site: 'a' }]])
  const filename = fleet.db.prepare('PRAGMA database_list').get().file
  const connect = (db = fleet.db) => createSupportAssignment({
    db, registry: fleet.registry, organizationId: 'org', synthetic: true, monotonicNow: () => 0,
    resolveTarget({ binding }) {
      return { ...targets.get(binding), operations: ['inspect'], expiresAt: start + 120_000 }
    },
    verifyContext(principal) {
      const actor = principal
      const base = { actor, organizationId: 'org', synthetic: true, revision: 'current' }
      for (const [binding, target] of targets) {
        for (const role of ['host', 'user']) {
          if (principal === target[role]) return { ...base, role, binding, site: target.site }
        }
      }
      return {
        ...base, role: principal === admin ? 'dispatcher' : 'operator',
        scopeRevision: fleet.registry.me(actor).scopeRevision,
      }
    },
  })
  const command = (action, revision, target = original) => ({
    action, revision, site: target.site, deviceId: target.id,
    generation: target.generation, authorityRevision: 'current',
  })
  const action = { operation: 'inspect', hostId: host.id, userId: user.id, parameters: { sample: 1 } }
  function openConnection() {
    const db = new DatabaseSync(filename)
    t.after(() => db.close())
    return db
  }
  return { original, fleet, operator, host, user, targets, connect, command, action, openConnection }
}

function acknowledge(support, f, operator, claim, host = f.host, target = f.original) {
  const controller = support.mutate(operator, f.command('controller-ack', claim.revision, target))
  return support.mutate(host, f.command('host-ack', controller.revision, target))
}

test('offboarding and exact host stop survive reopen and site move', t => {
  const f = assignmentFixture(t)
  let support = f.connect()
  const opened = support.mutate(admin, f.command('open', null))
  const claim = support.mutate(viewer, f.command('claim', opened.revision))
  const active = acknowledge(support, f, viewer, claim)
  const id = claim.assignmentId
  const proof = support.requestConsent(viewer, id, f.action)
  support.decideConsent(f.user, id, proof.id, f.action, 'approve')
  const revoked = support.mutate(admin, f.command('offboard', active.revision))
  const stop = support.receiveStop(f.host, id)
  assert.throws(() => support.confirmStop(f.host, id, {
    ...f.command('host-stop', revoked.revision), authorityRevision: 'expired',
  }, stop), { status: 409 })
  assert.equal(support.list(admin, 'a')[0].hostConfirmedStop, false)

  const moved = { ...f.original, site: 'b' }
  f.fleet.restart([moved])
  const newHost = { ...f.host, id: 'new-host', subject: 'new-host' }
  const newUser = { ...f.user, id: 'new-user', subject: 'new-user' }
  f.targets.set(f.fleet.binding(moved), { site: 'b', host: newHost, user: newUser })
  support = f.connect(f.openConnection())
  assert.throws(() => support.consumeConsent(viewer, id, proof.id, f.action), { status: 409 })
  assert.throws(() => support.list(viewer, 'a'), { status: 403 })
  assert.throws(() => support.mutate(admin, f.command('open', null, moved)), { status: 409 })
  const confirm = f.command('host-stop', revoked.revision)
  assert.throws(() => support.confirmStop(newHost, id, confirm, stop), { status: 403 })
  assert.throws(() => support.confirmStop(f.host, id, f.command('host-stop', active.revision), stop), { status: 409 })
  assert.equal(support.confirmStop(f.host, id, confirm, stop).hostConfirmedStop, true)

  const movedOpen = support.mutate(admin, f.command('open', null, moved))
  const next = support.mutate(f.operator, f.command('claim', movedOpen.revision, moved))
  acknowledge(support, f, f.operator, next, newHost, moved)
  const action = { ...f.action, hostId: newHost.id, userId: newUser.id }
  assert.throws(() => support.consumeConsent(f.operator, next.assignmentId, proof.id, action), { status: 404 })
  const fresh = support.requestConsent(f.operator, next.assignmentId, action)
  assert.throws(() => support.decideConsent(f.user, next.assignmentId, fresh.id, action, 'approve'), { status: 403 })
  support.decideConsent(newUser, next.assignmentId, fresh.id, action, 'approve')
  assert.deepEqual(support.consumeConsent(f.operator, next.assignmentId, fresh.id, action), { state: 'consumed' })
})

test('moving a live assignment closes consumption before dispatcher cleanup', t => {
  const f = assignmentFixture(t)
  let support = f.connect()
  const opened = support.mutate(admin, f.command('open', null))
  const claim = support.mutate(viewer, f.command('claim', opened.revision))
  const active = acknowledge(support, f, viewer, claim)
  const proof = support.requestConsent(viewer, claim.assignmentId, f.action)
  support.decideConsent(f.user, claim.assignmentId, proof.id, f.action, 'approve')

  f.fleet.restart([{ ...f.original, site: 'b' }])
  support = f.connect(f.openConnection())
  assert.throws(() => support.consumeConsent(viewer, claim.assignmentId, proof.id, f.action), { status: 409 })
  const revoked = support.mutate(admin, f.command('revoke', active.revision))
  const stop = support.receiveStop(f.host, claim.assignmentId)
  assert.equal(support.confirmStop(f.host, claim.assignmentId, f.command('host-stop', revoked.revision), stop)
    .hostConfirmedStop, true)
})

test('replacement generation stays blocked until the original host stops', t => {
  const f = assignmentFixture(t)
  let support = f.connect()
  const opened = support.mutate(admin, f.command('open', null))
  const claim = support.mutate(viewer, f.command('claim', opened.revision))
  const active = acknowledge(support, f, viewer, claim)
  const proof = support.requestConsent(viewer, claim.assignmentId, f.action)
  support.decideConsent(f.user, claim.assignmentId, proof.id, f.action, 'approve')

  const replacement = { ...f.original, generation: 2, fingerprint: device(2).fingerprint }
  f.fleet.restart([replacement])
  support = f.connect(f.openConnection())
  assert.throws(() => support.consumeConsent(viewer, claim.assignmentId, proof.id, f.action), { status: 409 })
  f.targets.set(f.fleet.binding(replacement), {
    site: 'a', host: { ...f.host, subject: 'replacement-host' }, user: f.user,
  })
  const next = support.mutate(admin, f.command('open', null, replacement))
  assert.throws(() => support.mutate(f.operator, f.command('claim', next.revision, replacement)), { status: 409 })
  const revoked = support.mutate(admin, f.command('revoke', active.revision))
  const stop = support.receiveStop(f.host, claim.assignmentId)
  support.confirmStop(f.host, claim.assignmentId, f.command('host-stop', revoked.revision), stop)

  const assigned = support.mutate(f.operator, f.command('claim', next.revision, replacement))
  assert.notEqual(assigned.assignmentId, claim.assignmentId)
  assert.equal(assigned.hostAcknowledged, false)
})
