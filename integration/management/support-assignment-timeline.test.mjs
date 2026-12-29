import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSupportAssignment } from './registry/support-assignment.mjs'
import { admin, device, fixture, start, viewer } from './tests/relay-alerts-fixture.mjs'

function setup(t) {
  const target = device(1)
  const fleet = fixture(t, [target])
  const host = { ...viewer, id: 'host', subject: 'host' }
  const user = { ...viewer, id: 'user', subject: 'user' }
  const binding = fleet.binding(target)
  const support = createSupportAssignment({
    db: fleet.db, registry: fleet.registry, organizationId: 'org', synthetic: true, monotonicNow: () => 0,
    resolveTarget: () => ({ host, user, operations: ['inspect'], expiresAt: start + 120_000 }),
    verifyContext(actor) {
      const role = actor === admin ? 'dispatcher' : actor === host ? 'host' : actor === user ? 'user' : 'operator'
      return {
        actor, role, organizationId: 'org', synthetic: true, revision: 'current', binding, site: 'a',
        scopeRevision: role === 'dispatcher' || role === 'operator' ? fleet.registry.me(actor).scopeRevision : undefined,
      }
    },
  })
  const command = (action, revision, authorityRevision = 'current') => ({
    action, revision, authorityRevision, site: 'a', deviceId: target.id, generation: target.generation,
  })
  const open = support.mutate(admin, command('open', null))
  const claim = support.mutate(viewer, command('claim', open.revision))
  const { reviewRevision } = support.listReviewed(viewer, 'a')
  const { items: [controller] } = support.mutateReviewed(viewer,
    command('controller-ack', claim.revision, reviewRevision))
  const active = support.mutate(host, command('host-ack', controller.revision))
  const action = { operation: 'inspect', hostId: host.id, userId: user.id, parameters: { sample: 'private' } }
  const { assignmentId: id } = claim
  return { support, host, user, active, id, action, command, db: fleet.db }
}

const queueActions = ['open', 'claim', 'controller-ack', 'host-ack']
const events = (support, actor = admin) => support.listReviewed(actor, 'a').items[0].events

test('successful proof writes interleave with queue receipts at the same timestamp', t => {
  const { support, host, user, id, action, active, command } = setup(t)
  const denied = support.requestConsent(viewer, id, action).id
  assert.throws(() => support.decideConsent(host, id, denied, action, 'approve'), { status: 403 })
  support.decideConsent(user, id, denied, action, 'deny')
  support.decideConsent(user, id, denied, action, 'deny')
  assert.throws(() => support.consumeConsent(viewer, id, denied, action), { code: 'host-denied' })
  const used = support.requestConsent(viewer, id, action).id
  assert.throws(() => support.consumeConsent(viewer, id, used, action), { code: 'consent-pending' })
  support.decideConsent(user, id, used, action, 'approve')
  support.consumeConsent(viewer, id, used, action)
  assert.throws(() => support.consumeConsent(viewer, id, used, action), { code: 'consent-consumed' })
  assert.throws(() => support.listReviewed(host, 'a'), { status: 403 })
  assert.throws(() => support.listReviewed(user, 'a'), { status: 403 })
  assert.deepEqual(events(support, viewer), events(support))
  const review = support.listReviewed(admin, 'a')
  assert.throws(() => support.mutateReviewed(admin, command('revoke', active.revision, 'stale')), { status: 409 })
  const revoked = support.mutateReviewed(admin, command('revoke', active.revision, review.reviewRevision)).items[0]
  const reply = support.receiveStop(host, id)
  const stopped = support.confirmStop(host, id, command('host-stop', revoked.revision), reply)
  const replacement = { ...admin }
  support.mutate(replacement, command('claim', stopped.revision))
  assert.deepEqual(events(support), [
    ...queueActions, 'consent-requested', 'consent-denied', 'consent-requested',
    'consent-approved', 'consent-consumed', 'revoke', 'host-stop', 'claim',
  ].map(action => ({ action, at: new Date(start).toISOString() })))
  assert.deepEqual(events(support, replacement).map(event => event.action),
    [...queueActions, 'revoke', 'host-stop', 'claim'])
  assert.throws(() => support.requestConsent(viewer, id, action), { status: 409 })
})

test('SQLite timeline and proof failures roll back together and permit an exact retry', t => {
  const { support, user, id, action, db } = setup(t)
  const failInsert = target => db.exec(`
    CREATE TRIGGER reject_timeline BEFORE INSERT ON ${target}
    BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;
  `)
  failInsert('support_assignment_event')
  assert.throws(() => support.requestConsent(viewer, id, action), /fixture write failure/)
  assert.equal(db.prepare('SELECT count(*) AS count FROM support_consent').get().count, 0)
  assert.deepEqual(events(support).map(event => event.action), queueActions)
  db.exec('DROP TRIGGER reject_timeline')
  const proof = support.requestConsent(viewer, id, action).id
  db.exec(`
    CREATE TRIGGER reject_timeline AFTER UPDATE ON support_consent
    BEGIN SELECT RAISE(ABORT, 'fixture write failure'); END;
  `)
  assert.throws(() => support.decideConsent(user, id, proof, action, 'approve'), /fixture write failure/)
  assert.equal(db.prepare('SELECT state FROM support_consent WHERE id = ?').get(proof).state, 'pending')
  assert.deepEqual(events(support).map(event => event.action), [...queueActions, 'consent-requested'])
  db.exec('DROP TRIGGER reject_timeline')
  support.decideConsent(user, id, proof, action, 'approve')
  failInsert('support_assignment_event')
  assert.throws(() => support.consumeConsent(viewer, id, proof, action), /fixture write failure/)
  assert.equal(db.prepare('SELECT state FROM support_consent WHERE id = ?').get(proof).state, 'approved')
  db.exec('DROP TRIGGER reject_timeline')
  support.consumeConsent(viewer, id, proof, action)
  assert.deepEqual(events(support).map(event => event.action),
    [...queueActions, 'consent-requested', 'consent-approved', 'consent-consumed'])
})

test('reviewed queue write rolls back when its timeline snapshot cannot be read', t => {
  const { support, active, command, db } = setup(t)
  const review = support.listReviewed(admin, 'a')
  const revoke = command('revoke', active.revision, review.reviewRevision)
  db.exec('ALTER TABLE support_assignment_event RENAME TO unavailable_timeline')
  assert.throws(() => support.mutateReviewed(admin, revoke), { status: 503, code: 'unavailable' })
  assert.equal(support.list(admin, 'a')[0].revision, active.revision)
  db.exec('ALTER TABLE unavailable_timeline RENAME TO support_assignment_event')
  assert.equal(support.mutateReviewed(admin, revoke).items[0].events.at(-1).action, 'revoke')
})
