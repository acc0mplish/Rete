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
  const identities = new Map()
  const filename = fleet.db.prepare('PRAGMA database_list').get().file
  const monotonicNow = () => 0
  const connect = (db = fleet.db, clock = monotonicNow) => createSupportAssignment({
    db, registry: fleet.registry, organizationId: 'org', synthetic: true, monotonicNow: clock,
    resolveTarget({ binding }) {
      return { ...targets.get(binding), operations: ['inspect'], expiresAt: start + 120_000 }
    },
    verifyContext(principal) {
      const actor = identities.get(principal) ?? principal
      const base = { actor, organizationId: 'org', synthetic: true, revision: 'current' }
      for (const [binding, target] of targets) {
        for (const role of ['host', 'user']) {
          if (principal === target[role]) return { ...base, role, binding, site: target.site }
        }
      }
      return {
        ...base, role: principal === admin ? 'dispatcher' : 'operator',
        scopeRevision: fleet.registry.me(principal).scopeRevision,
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
  return { original, fleet, operator, host, user, targets, identities, connect, command, action, openConnection }
}

function acknowledge(support, f, operator, claim, host = f.host, target = f.original) {
  const controller = support.mutate(operator, f.command('controller-ack', claim.revision, target))
  return support.mutate(host, f.command('host-ack', controller.revision, target))
}

test('one SQLite claim, separate consent, immediate revocation, exact stop, fresh owner proof', t => {
  const f = assignmentFixture(t)
  const support = f.connect()
  const secondDb = f.openConnection()
  const competing = f.connect(secondDb)
  const opened = support.mutate(admin, f.command('open', null))
  f.fleet.db.exec('BEGIN IMMEDIATE')
  try {
    assert.throws(() => competing.mutate(f.operator, f.command('claim', opened.revision)), { status: 503 })
  } finally {
    f.fleet.db.exec('ROLLBACK')
  }
  const claim = support.mutate(viewer, f.command('claim', opened.revision))
  const id = claim.assignmentId
  assert.throws(() => competing.mutate(f.operator, f.command('claim', opened.revision)), { status: 409 })
  assert.throws(() => support.requestConsent(viewer, id, f.action), { status: 409 })
  const controller = support.mutate(viewer, f.command('controller-ack', claim.revision))
  assert.throws(() => support.requestConsent(viewer, id, f.action), { status: 409 })
  const active = support.mutate(f.host, f.command('host-ack', controller.revision))
  const { id: proof } = support.requestConsent(viewer, id, f.action)
  assert.throws(() => support.consumeConsent(viewer, id, proof, f.action), { code: 'consent-pending' })
  assert.throws(() => support.decideConsent(f.host, id, proof, f.action, 'approve'), { status: 403 })
  assert.deepEqual(support.decideConsent(f.user, id, proof, f.action, 'approve'), { state: 'approved' })
  f.identities.set(viewer, { ...viewer, subject: 'replacement' })
  assert.throws(() => support.consumeConsent(viewer, id, proof, f.action), { status: 403 })
  f.identities.delete(viewer)
  assert.throws(() => support.consumeConsent(viewer, id, proof, {
    ...f.action, parameters: { sample: 2 },
  }), { status: 404 })

  const revoked = support.mutate(admin, f.command('revoke', active.revision))
  assert.throws(() => competing.consumeConsent(viewer, id, proof, f.action), { status: 409 })
  assert.throws(() => competing.mutate(f.operator, f.command('claim', revoked.revision)), { status: 409 })
  const stop = support.receiveStop(f.host, id)
  const confirm = f.command('host-stop', revoked.revision)
  assert.throws(() => support.mutate(f.host, confirm), { status: 403 })
  assert.throws(() => support.confirmStop(f.host, id, confirm, { ...stop, stopId: proof }), { status: 404 })
  assert.throws(() => support.confirmStop(f.host, id, confirm, { ...stop, receipt: proof }), { status: 409 })
  const stopped = competing.confirmStop(f.host, id, confirm, stop)
  const next = competing.mutate(f.operator, f.command('claim', stopped.revision))
  assert.notEqual(next.assignmentId, id)
  acknowledge(competing, f, f.operator, next)
  assert.throws(() => competing.consumeConsent(f.operator, next.assignmentId, proof, f.action), { status: 404 })
  const fresh = competing.requestConsent(f.operator, next.assignmentId, f.action)
  competing.decideConsent(f.user, next.assignmentId, fresh.id, f.action, 'approve')
  assert.deepEqual(competing.consumeConsent(f.operator, next.assignmentId, fresh.id, f.action), { state: 'consumed' })
  assert.throws(() => competing.consumeConsent(f.operator, next.assignmentId, fresh.id, f.action),
    { code: 'consent-consumed' })
})
