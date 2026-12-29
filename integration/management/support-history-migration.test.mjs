import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { prepareSupportReceipts } from './registry/support-receipts.mjs'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

function legacy(t) {
  const f = fixture(t, [device(1), device(2)])
  const { db } = f
  db.exec(`
      CREATE TABLE IF NOT EXISTS support_queue (
        binding TEXT PRIMARY KEY,
        device_id TEXT NOT NULL,
        site TEXT NOT NULL,
        generation INTEGER NOT NULL CHECK (generation > 0),
        revision INTEGER NOT NULL CHECK (revision > 0),
        owner TEXT,
        controller_ack INTEGER NOT NULL DEFAULT 0 CHECK (controller_ack IN (0, 1)),
        host_ack INTEGER NOT NULL DEFAULT 0 CHECK (host_ack BETWEEN 0 AND controller_ack),
        revoked INTEGER NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
        host_stop INTEGER NOT NULL DEFAULT 0 CHECK (host_stop BETWEEN 0 AND revoked),
        CHECK (owner IS NOT NULL OR controller_ack = 0),
        CHECK (owner IS NULL OR revoked = 0)
      ) STRICT;
      CREATE INDEX IF NOT EXISTS support_queue_site_owner ON support_queue(site, owner);
      CREATE INDEX IF NOT EXISTS support_queue_device ON support_queue(device_id);
      CREATE TABLE IF NOT EXISTS support_offboarded (
        site TEXT NOT NULL,
        actor TEXT NOT NULL,
        PRIMARY KEY (site, actor)
      ) STRICT;
  `)
  const receipt = prepareSupportReceipts(db)
  const old = f.binding(device(1))
  const live = f.binding(device(2))
  function seed(binding, id, claimed) {
    const actor = 'a'.repeat(64)
    db.prepare(`INSERT INTO support_queue (binding, device_id, site, generation, revision, owner)
      VALUES (?, ?, 'a', 1, ?, ?)`).run(binding, id, claimed ? 2 : 1, claimed ? actor : null)
    receipt({ binding, revision: 1 }, 'open', actor, actor, null)
    if (claimed) receipt({ binding, revision: 2 }, 'claim', actor, actor, null)
  }
  seed(old, 'pc-1', true)
  seed(live, 'pc-2', false)
  const connect = () => createSupportQueue({
    db, registry: f.registry, synthetic: true, organizationId: 'org',
    verifyContext(actor) {
      return { actor, role: actor === admin ? 'dispatcher' : 'operator', organizationId: 'org',
        scopeRevision: f.registry.me(actor).scopeRevision, synthetic: true, revision: 'current' }
    },
  })
  assert.equal(db.prepare("SELECT 1 FROM sqlite_schema WHERE name = 'support_origin'").get(), undefined)
  return { ...f, old, live, connect, seed }
}

test('legacy retirement remains reviewable after re-enrollment with independent evidence', t => {
  const f = legacy(t)
  f.restart([device(2)])
  f.restart([{ ...device(1), generation: 2, fingerprint: device(3).fingerprint }, device(2)])
  const queue = f.connect()
  const items = queue.listReviewed(admin, 'a').items
  assert.deepEqual(items.map(item => [item.deviceId, item.historical]), [['pc-2', false], ['pc-1', true]])
  assert.deepEqual(items[1].events.map(event => event.action), ['open', 'claim'])
  assert.deepEqual(f.connect().listReviewed(admin, 'a').items, items)
  f.db.prepare('DELETE FROM retired_recovery_witness WHERE binding = ?').run(f.old)
  assert.throws(() => queue.listReviewed(admin, 'a'), { status: 503 })
})

test('legacy replacement without binding proof quarantines only unverifiable archives', t => {
  const f = legacy(t)
  const forged = randomUUID()
  f.seed(forged, 'pc-2', true)
  f.restart([{ ...device(1), generation: 2, fingerprint: device(3).fingerprint }, device(2)])
  const queue = f.connect()
  const live = queue.listReviewed(admin, 'a').items
  assert.deepEqual(live.map(item => item.deviceId), ['pc-2'])
  assert.deepEqual(queue.list(admin, 'a').map(item => item.deviceId), ['pc-2'])
  assert.deepEqual(new Set(f.db.prepare('SELECT binding FROM support_legacy_quarantine').all()
    .map(row => row.binding)), new Set([f.old, forged]))
  assert.equal(f.db.prepare('SELECT count(*) AS n FROM support_receipt').get().n, 5)
  queue.mutate(viewer, { site: 'a', deviceId: 'pc-2', generation: 1, action: 'claim',
    revision: live[0].revision, authorityRevision: 'current' })
  assert.equal(f.connect().listReviewed(admin, 'a').items[0].assigned, true)
  f.db.prepare('DELETE FROM support_origin WHERE binding = ?').run(f.live)
  assert.throws(() => f.connect().list(admin, 'a'), { status: 503 })
})

test('legacy current assignment with substituted identity still fails closed', t => {
  const f = legacy(t)
  f.db.prepare("UPDATE support_queue SET device_id = 'pc-9' WHERE binding = ?").run(f.live)
  assert.throws(() => f.connect().listReviewed(admin, 'a'), { status: 503 })
})

for (const preopened of [false, true]) {
  test(`legacy move protects old ownership on new site ${preopened ? 'claim' : 'open'}`, t => {
    const f = legacy(t)
    f.restart([device(1, 20, 'b'), device(2)])
    if (preopened) {
      const binding = f.binding(device(1))
      f.seed(binding, 'pc-1', false)
      f.db.prepare("UPDATE support_queue SET site = 'b' WHERE binding = ?").run(binding)
    }
    const queue = f.connect()
    const rows = queue.listReviewed(admin, 'b').items
    assert.equal(rows.length, Number(preopened))
    assert.ok(rows.every(row => row.site === 'b' && !row.assigned && !row.historical))
    const command = { site: 'b', deviceId: 'pc-1', generation: 1, authorityRevision: 'current',
      action: preopened ? 'claim' : 'open', revision: rows[0]?.revision ?? null }
    assert.throws(() => queue.mutate(preopened ? { ...admin } : admin, command),
      { status: 409, code: 'stale-support' })
    const [live] = queue.list(viewer, 'a')
    assert.equal(queue.mutate(viewer, { ...command, site: 'a', deviceId: 'pc-2',
      action: 'claim', revision: live.revision }).assigned, true)
  })
}

test('a move requires the old host stop receipt even if the queue flag says stopped', t => {
  const f = legacy(t)
  f.restart([device(1, 20, 'b'), device(2)])
  const queue = f.connect()
  const open = () => queue.mutate(admin, { action: 'open', site: 'b', deviceId: 'pc-1',
    generation: 1, revision: null, authorityRevision: 'current' })
  f.db.prepare('UPDATE support_queue SET owner = NULL, revoked = 1, host_stop = 1, revision = 4 WHERE binding = ?')
    .run(f.old)
  assert.throws(open, { status: 503 })
  const receipt = prepareSupportReceipts(f.db)
  const actor = 'a'.repeat(64)
  receipt({ binding: f.old, revision: 3 }, 'revoke', actor, actor, actor)
  receipt({ binding: f.old, revision: 4 }, 'host-stop', 'b'.repeat(64), actor, null)
  assert.equal(open().site, 'b')
})

test('legacy open without a claim stays private and permits work at the new site', t => {
  const f = legacy(t)
  f.restart([device(1), device(2, 20, 'b')])
  const queue = f.connect()
  assert.ok(f.db.prepare('SELECT 1 FROM support_legacy_quarantine WHERE binding = ?').get(f.live))
  assert.deepEqual(queue.listReviewed(admin, 'a').items.map(row => row.deviceId), ['pc-1'])
  assert.deepEqual(queue.listReviewed(admin, 'b').items, [])
  const command = { site: 'b', deviceId: 'pc-2', generation: 1, authorityRevision: 'current' }
  const opened = queue.mutate(admin, { ...command, action: 'open', revision: null })
  assert.ok(queue.mutate({ ...admin }, { ...command, action: 'claim', revision: opened.revision }).assigned)
  const [item] = queue.listReviewed(admin, 'b').items
  assert.deepEqual(item.events.map(event => event.action), ['open', 'claim'])
  assert.equal(JSON.stringify(item).includes(f.live), false)
})

for (const migrated of [false, true]) {
  test(`revoked flag rollback cannot hide an unconfirmed owner (legacy=${migrated})`, t => {
    const f = legacy(t)
    if (!migrated) f.connect()
    const actor = 'a'.repeat(64)
    prepareSupportReceipts(f.db)({ binding: f.old, revision: 3 }, 'revoke', actor, actor, actor)
    f.db.prepare('UPDATE support_queue SET owner = NULL, revision = 3, revoked = 1 WHERE binding = ?').run(f.old)
    f.restart([device(1, 20, 'b'), device(2)])
    const queue = f.connect()
    const open = () => queue.mutate(admin, { site: 'b', deviceId: 'pc-1', generation: 1,
      action: 'open', revision: null, authorityRevision: 'current' })
    assert.throws(open, { status: 409, code: 'stale-support' })
    f.db.prepare('UPDATE support_queue SET revoked = 0 WHERE binding = ?').run(f.old)
    assert.throws(open, { status: 503, code: 'unavailable' })
    assert.deepEqual(queue.listReviewed(admin, 'b').items, [])
    assert.deepEqual(queue.list(viewer, 'a').map(row => row.deviceId), ['pc-2'])
  })
}
