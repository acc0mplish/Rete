import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

const devices = [device(1), device(2, 20, 'b')]
const host = { id: 'host', issuer: 'private-issuer', subject: 'private-host' }

function connect(db, registry, resolve = principal => principal) {
  db.exec('PRAGMA busy_timeout = 5000')
  return createSupportQueue({
    db, registry, organizationId: 'org', synthetic: true,
    verifyContext(principal) {
      const actor = resolve(principal)
      if (!actor) return null
      const scope = actor === host
        ? { site: 'a', binding: db.prepare("SELECT binding FROM assignment WHERE id = 'pc-1'").get().binding }
        : { scopeRevision: registry.me(actor).scopeRevision }
      return {
        actor, synthetic: true, organizationId: 'org', revision: 'private-authority',
        role: actor === host ? 'host' : actor === admin ? 'dispatcher' : 'operator', ...scope,
      }
    },
  })
}

function send(queue, actor, action, revision, extra = {}) {
  return queue.mutate(actor, {
    action, revision, site: 'a', deviceId: 'pc-1', generation: 1,
    authorityRevision: 'private-authority', ...extra,
  })
}

for (const retired of [false, true]) {
  for (const sql of [
    'DELETE FROM support_receipt WHERE revision = 2',
    'DELETE FROM support_receipt WHERE revision = 1',
    'DELETE FROM support_receipt WHERE revision = 3',
    'UPDATE support_queue SET controller_ack = 0',
    'UPDATE support_queue SET revision = 4',
    "UPDATE support_queue SET device_id = 'pc-2'",
    'UPDATE support_queue SET generation = 2',
    "UPDATE support_queue SET site = 'b'",
    "UPDATE support_origin SET enrollment_sequence = (SELECT sequence FROM enrollment_event WHERE id = 'pc-2')",
  ]) {
    test(`review rejects inconsistent history (retired=${retired}) ${sql}`, t => {
      const f = fixture(t, devices)
      let queue = connect(f.db, f.registry)
      const opened = send(queue, admin, 'open', null)
      const claimed = send(queue, viewer, 'claim', opened.revision)
      send(queue, viewer, 'controller-ack', claimed.revision)
      if (retired) {
        f.restart([{ ...devices[0], generation: 2, fingerprint: device(3).fingerprint }, devices[1]])
        queue = connect(f.db, f.registry)
      }
      const [item] = queue.listReviewed(admin, 'a').items
      assert.equal(item.historical, retired)
      assert.deepEqual(item.events.map(event => event.action), ['open', 'claim', 'controller-ack'])
      f.db.exec(sql)
      assert.throws(() => queue.listReviewed(admin, 'a'), { status: 503, code: 'unavailable' })
    })
  }
}

test('same certificate cannot justify a substituted assignment site', t => {
  const f = fixture(t, devices)
  const queue = connect(f.db, f.registry)
  send(queue, admin, 'open', null)
  f.db.exec("UPDATE assignment SET site = 'b' WHERE id = 'pc-1'; UPDATE support_queue SET site = 'b'")
  assert.throws(() => queue.listReviewed(admin, 'b'), { status: 503, code: 'unavailable' })
  assert.throws(() => queue.list(admin, 'a'), { status: 503, code: 'unavailable' })
})
