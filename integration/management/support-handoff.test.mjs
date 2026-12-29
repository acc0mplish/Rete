import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

test('handoff requires distinct acknowledgements and a new approval after host-confirmed stop', t => {
  const target = device(1)
  const f = fixture(t, [target, device(2)])
  const host = { ...viewer, id: 'host', subject: 'host' }
  let authorityRevision = 'current'
  const queue = createSupportQueue({
    db: f.db, registry: f.registry, organizationId: 'org', synthetic: true,
    verifyContext(actor) {
      const isHost = actor === host
      return {
        actor, organizationId: 'org', synthetic: true, revision: authorityRevision,
        role: isHost ? 'host' : actor === admin ? 'dispatcher' : 'operator',
        ...(isHost ? { site: 'a', binding: f.binding(target) }
          : { scopeRevision: f.registry.me(actor).scopeRevision }),
      }
    },
  })
  const send = (actor, action, revision, extra) => queue.mutate(actor, {
    action, revision, site: 'a', deviceId: target.id, generation: 1, authorityRevision, ...extra,
  })
  const stale = { status: 409, code: 'stale-support' }
  assert.throws(() => send(host, 'host-ack', 'a'.repeat(64), { deviceId: 'pc-2' }), { status: 404 })
  const opened = send(admin, 'open', null)
  const assigned = send(viewer, 'claim', opened.revision)
  assert.equal(assigned.assigned, true)
  assert.equal(assigned.controllerAcknowledged, false)
  assert.equal(assigned.hostAcknowledged, false)
  assert.throws(() => send(host, 'host-ack', assigned.revision), stale)
  assert.throws(() => send(viewer, 'host-ack', assigned.revision), { status: 403 })
  authorityRevision = 'refreshed'
  assert.throws(() => send(viewer, 'controller-ack', assigned.revision, { authorityRevision: 'current' }), stale)
  const acknowledged = send(viewer, 'controller-ack', assigned.revision)
  assert.equal(acknowledged.controllerAcknowledged, true)
  assert.equal(acknowledged.hostAcknowledged, false)
  const approved = send(host, 'host-ack', acknowledged.revision)
  assert.equal(approved.hostAcknowledged, true)
  const revoked = send(admin, 'revoke', approved.revision)
  assert.equal(revoked.priorRevoked, true)
  assert.equal(revoked.hostConfirmedStop, false)
  assert.equal(revoked.assigned, false)
  assert.throws(() => send(viewer, 'claim', revoked.revision), stale)
  assert.throws(() => send(host, 'host-ack', acknowledged.revision), stale)
  assert.throws(() => send(admin, 'host-stop', revoked.revision), { status: 403 })
  const stopped = send(host, 'host-stop', revoked.revision)
  assert.equal(stopped.hostConfirmedStop, true)
  const reassigned = send(viewer, 'claim', stopped.revision)
  assert.equal(reassigned.hostAcknowledged, false)
  assert.equal(reassigned.controllerAcknowledged, false)
  assert.throws(() => send(host, 'host-stop', revoked.revision), stale)
  assert.throws(() => send(host, 'host-ack', reassigned.revision), stale)
  assert.deepEqual(Object.keys(reassigned).sort(), [
    'assigned', 'assignedToYou', 'controllerAcknowledged', 'deviceId', 'generation',
    'hostAcknowledged', 'hostConfirmedStop', 'priorRevoked', 'revision', 'site',
  ])
  assert.deepEqual(f.db.prepare('SELECT action FROM support_receipt ORDER BY revision').all().map(row => row.action),
    ['open', 'claim', 'controller-ack', 'host-ack', 'revoke', 'host-stop', 'claim'])
})

test('authority turnover during command resolution leaves queue and receipts unchanged', t => {
  const f = fixture(t)
  let subject = admin.subject
  const queue = createSupportQueue({
    db: f.db, registry: f.registry, organizationId: 'org', synthetic: true,
    verifyContext() {
      const actor = { ...admin, subject }
      subject = 'replacement'
      return {
        actor, organizationId: 'org', synthetic: true, revision: 'current', role: 'dispatcher',
        scopeRevision: f.registry.me(admin).scopeRevision,
      }
    },
  })
  assert.throws(() => queue.mutate(admin, {
    action: 'open', site: 'a', deviceId: 'pc-1', generation: 1, revision: null, authorityRevision: 'current',
  }), { status: 403 })
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM support_queue').get().count, 0)
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM support_receipt').get().count, 0)
})
