import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

test('site offboarding returns every owned request and persists revocation and membership denial', t => {
  const targets = [device(1), device(2)]
  const f = fixture(t, targets)
  const host = { id: 'host', issuer: 'synthetic', subject: 'host' }
  const replacement = { ...admin, subject: 'replacement' }
  const operator = { ...admin }
  function queue() {
    return createSupportQueue({
      db: f.db, registry: f.registry, organizationId: 'org', synthetic: true,
      verifyContext(actor) {
        const role = actor === host ? 'host' : actor === admin ? 'dispatcher' : 'operator'
        return {
          actor, role, organizationId: 'org', synthetic: true, revision: 'current',
          ...(role === 'host' ? { site: 'a', binding: f.binding(targets[0]) }
            : { scopeRevision: f.registry.me(actor).scopeRevision }),
        }
      },
    })
  }
  let support = queue()
  const send = (actor, action, revision, deviceId = 'pc-1') => support.mutate(actor, {
    action, revision, site: 'a', deviceId, generation: 1, authorityRevision: 'current',
  })
  const first = send(admin, 'open', null)
  const second = send(admin, 'open', null, 'pc-2')
  const claimed = send(viewer, 'claim', first.revision)
  send(viewer, 'claim', second.revision, 'pc-2')
  const controller = send(viewer, 'controller-ack', claimed.revision)
  const approved = send(host, 'host-ack', controller.revision)
  assert.throws(() => send(admin, 'offboard', claimed.revision), { status: 409 })
  const offboarded = send(admin, 'offboard', approved.revision)
  f.restart()
  support = queue()
  const backlog = support.list(operator, 'a')
  assert.equal(backlog.length, 2)
  assert.deepEqual(backlog[0], offboarded)
  for (const entry of backlog) {
    assert.equal(entry.assigned, false)
    assert.equal(entry.priorRevoked, true)
    assert.equal(entry.hostConfirmedStop, false)
    assert.equal(entry.hostAcknowledged, false)
  }
  assert.throws(() => support.list(viewer, 'a'), { status: 403 })
  assert.throws(() => support.list(replacement, 'a'), { status: 403 })
  assert.throws(() => send(operator, 'claim', offboarded.revision), { status: 409 })
  const stopped = send(host, 'host-stop', offboarded.revision)
  assert.throws(() => send(viewer, 'claim', stopped.revision), { status: 403 })
  const assigned = send(operator, 'claim', stopped.revision)
  assert.equal(assigned.hostAcknowledged, false)
  assert.throws(() => send(host, 'host-ack', controller.revision), { status: 409 })
  assert.equal(f.db.prepare("SELECT count(*) AS count FROM support_receipt WHERE action = 'offboard'").get().count, 2)
})
