import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

function replacementFixture(t, site = 'a', approved = false) {
  const first = device(1)
  const second = { ...first, generation: 2, fingerprint: device(2).fingerprint, site }
  const f = fixture(t, [first])
  const original = { ...viewer, id: 'old-host', subject: 'old-host' }
  const replacement = { ...viewer, id: 'new-host', subject: 'new-host' }
  const binding = f.binding(first)
  const hosts = new Map([[original, { binding, site: 'a' }]])
  function connect() {
    return createSupportQueue({
      db: f.db, registry: f.registry, organizationId: 'org', synthetic: true,
      verifyContext(actor) {
        return {
          actor, organizationId: 'org', synthetic: true, revision: 'current',
          role: hosts.has(actor) ? 'host' : actor === admin ? 'dispatcher' : 'operator',
          ...(hosts.get(actor) ?? { scopeRevision: f.registry.me(actor).scopeRevision }),
        }
      },
    })
  }
  let queue = connect()
  const send = (actor, action, target, revision, authorityRevision = 'current') => queue.mutate(actor, {
    action, revision, authorityRevision, deviceId: target.id, generation: target.generation, site: target.site,
  })
  const opened = send(admin, 'open', first, null)
  let prior = send(viewer, 'claim', first, opened.revision)
  if (approved) {
    const controller = send(viewer, 'controller-ack', first, prior.revision)
    prior = send(original, 'host-ack', first, controller.revision)
  }
  function restart() {
    f.restart([second])
    hosts.set(replacement, { binding: f.binding(second), site })
    queue = connect()
  }
  restart()
  const list = (actor, scope = 'a') => queue.list(actor, scope)
  const receipts = () => f.db.prepare(
    'SELECT action FROM support_receipt WHERE binding = ? ORDER BY revision',
  ).all(binding).map(row => row.action)
  return { first, second, original, replacement, prior, send, list, restart, receipts }
}

test('a claimed retired request cannot block or authorize a replacement generation', t => {
  const { first, second, original, replacement, prior, send, list, restart, receipts } = replacementFixture(t)
  assert.equal(prior.assigned, true)
  assert.equal(prior.assignedToYou, true)
  assert.deepEqual(list(admin), [{ ...prior, assignedToYou: false }])
  assert.deepEqual(list(viewer), [])
  assert.throws(() => send(viewer, 'controller-ack', first, prior.revision), { status: 404 })
  assert.throws(() => send(admin, 'revoke', first, prior.revision, 'expired'), { status: 409 })
  assert.throws(() => send(viewer, 'revoke', first, prior.revision), { status: 403 })
  const opened = send(admin, 'open', second, null)
  assert.throws(() => send(viewer, 'claim', second, prior.revision), { status: 409 })
  const claimed = send(viewer, 'claim', second, opened.revision)
  const controller = send(viewer, 'controller-ack', second, claimed.revision)
  assert.throws(() => send(original, 'host-ack', second, controller.revision), { status: 404 })
  const active = send(replacement, 'host-ack', second, controller.revision)
  assert.equal(active.assignedToYou, false)
  assert.throws(() => send(admin, 'revoke', second, prior.revision), { status: 409 })
  const pending = send(admin, 'revoke', first, prior.revision)
  assert.equal(pending.priorRevoked, true)
  assert.equal(pending.hostConfirmedStop, false)
  restart()
  assert.deepEqual(list(admin), [active, pending])
  assert.deepEqual(list(viewer), [{ ...active, assignedToYou: true }])
  assert.throws(() => send(replacement, 'host-stop', first, pending.revision), { status: 404 })
  assert.throws(() => send(original, 'host-stop', second, pending.revision), { status: 404 })
  assert.throws(() => send(admin, 'host-stop', first, pending.revision), { status: 403 })
  assert.deepEqual(receipts(), ['open', 'claim', 'revoke'])
  const stopped = send(original, 'host-stop', first, pending.revision)
  assert.equal(stopped.hostConfirmedStop, true)
  assert.throws(() => send(original, 'host-stop', first, pending.revision), { status: 404 })
  assert.throws(() => send(viewer, 'claim', first, stopped.revision), { status: 404 })
  assert.deepEqual(receipts(), ['open', 'claim', 'revoke', 'host-stop'])
  assert.deepEqual(list(admin), [active])
})

test('offboarding an approved retired binding preserves original site and stop authority', t => {
  const { first, second, prior, original, replacement, send, list, restart, receipts } =
    replacementFixture(t, 'b', true)
  assert.throws(() => send(admin, 'offboard', { ...first, site: 'b' }, prior.revision), { status: 404 })
  const pending = send(admin, 'offboard', first, prior.revision)
  assert.equal(pending.hostAcknowledged, false)
  assert.equal(pending.hostConfirmedStop, false)
  assert.throws(() => list(viewer), { status: 403 })
  const opened = send(admin, 'open', second, null)
  restart()
  assert.deepEqual(list(admin), [pending])
  assert.deepEqual(list(admin, 'b'), [opened])
  assert.throws(() => send(replacement, 'host-stop', first, pending.revision), { status: 404 })
  assert.equal(send(original, 'host-stop', first, pending.revision).hostConfirmedStop, true)
  assert.deepEqual(receipts(), ['open', 'claim', 'controller-ack', 'host-ack', 'offboard', 'host-stop'])
  assert.deepEqual(list(admin), [])
  assert.deepEqual(list(admin, 'b'), [opened])
})
