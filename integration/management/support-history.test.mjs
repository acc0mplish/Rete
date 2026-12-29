import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { createRegistry } from './registry.mjs'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

const devices = [device(1), device(2, 20, 'b')]
const replacement = { ...viewer, id: 'replacement', subject: 'private-replacement' }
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

function reviewed(review, action) {
  const { deviceId, generation, revision } = review.items[0]
  return { deviceId, generation, revision, site: review.site, action, authorityRevision: review.reviewRevision }
}

function claim(queue, actor, command) {
  try {
    return { view: queue.mutateReviewed(actor, command) }
  } catch (error) {
    return { error: error.code }
  }
}

function concurrentRegistry(file) {
  return createRegistry({
    db: file, devices, members: [admin, viewer, replacement],
    organization: { id: 'org', label: 'Fleet' },
    sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
  })
}

if (!isMainThread) {
  const db = new DatabaseSync(workerData.file)
  const registry = concurrentRegistry(workerData.file)
  const queue = connect(db, registry)
  const command = reviewed(queue.listReviewed(replacement, 'a'), 'claim')
  const latch = new Int32Array(workerData.start)
  parentPort.postMessage('ready')
  Atomics.wait(latch, 0, 0)
  const result = claim(queue, replacement, command)
  db.close()
  registry.close()
  parentPort.postMessage(result)
} else {
  test('concurrent reviewed claims on real SQLite append exactly one assignment event', async t => {
    const f = fixture(t, devices)
    const { file } = f.db.prepare('PRAGMA database_list').get()
    const registry = concurrentRegistry(file)
    t.after(() => registry.close())
    const queue = connect(f.db, registry)
    send(queue, admin, 'open', null)
    const command = reviewed(queue.listReviewed(viewer, 'a'), 'claim')
    assert.throws(() => queue.mutateReviewed(replacement, command), { status: 409, code: 'stale-support' })
    const latch = new Int32Array(new SharedArrayBuffer(4))
    const worker = new Worker(new URL(import.meta.url), { workerData: { file, start: latch.buffer }, execArgv: [] })
    t.after(() => worker.terminate())
    assert.deepEqual(await once(worker, 'message'), ['ready'])
    const reply = once(worker, 'message')
    Atomics.store(latch, 0, 1)
    Atomics.notify(latch, 0)
    const local = claim(queue, viewer, command)
    const [remote] = await reply
    const outcomes = [local, remote]
    assert.equal(outcomes.filter(value => value.view?.items[0].assignedToYou).length, 1)
    assert.deepEqual(outcomes.filter(value => value.error), [{ error: 'stale-support' }])
    assert.deepEqual(queue.listReviewed(admin, 'a').items[0].events.map(event => event.action), ['open', 'claim'])
  })

  test('reviews are scoped, redact private fields and reject late host results after offboarding', t => {
    const f = fixture(t, devices)
    const session = {}
    let actor = viewer
    const queue = connect(f.db, f.registry, principal => principal === session ? actor : principal)
    send(queue, admin, 'open', null)
    send(queue, admin, 'open', null, { site: 'b', deviceId: 'pc-2' })
    const review = queue.listReviewed(session, 'a')
    assert.deepEqual(review.items.map(item => item.deviceId), ['pc-1'])
    assert.throws(() => queue.listReviewed(session, 'b'), { status: 404 })
    const claimed = queue.mutateReviewed(session, reviewed(review, 'claim'))
    const controller = queue.mutateReviewed(session, reviewed(claimed, 'controller-ack')).items[0]
    assert.equal(controller.hostAcknowledged, false)
    const active = send(queue, host, 'host-ack', controller.revision)
    assert.equal(active.hostAcknowledged, true)
    const dispatcher = queue.listReviewed(admin, 'a')
    const serialized = JSON.stringify(dispatcher)
    assert.doesNotMatch(serialized, /actor|owner|issuer|subject|binding|private-|pc-2|fingerprint/i)
    assert.deepEqual(dispatcher.items[0].events.map(Object.keys), Array(4).fill(['action', 'at']))
    const revoked = queue.mutateReviewed(admin, reviewed(dispatcher, 'offboard')).items[0]
    assert.equal(revoked.hostAcknowledged, false)
    assert.throws(() => queue.listReviewed(session, 'a'), { status: 403 })
    assert.throws(() => send(queue, host, 'host-ack', controller.revision), { status: 409 })
    send(queue, host, 'host-stop', revoked.revision)
    assert.deepEqual(queue.listReviewed(admin, 'a').items[0].events.map(event => event.action),
      ['open', 'claim', 'controller-ack', 'host-ack', 'offboard', 'host-stop'])
    actor = admin
    const current = queue.listReviewed(session, 'a')
    assert.notEqual(current.reviewRevision, review.reviewRevision)
    assert.throws(() => queue.mutateReviewed(session, {
      ...reviewed(current, 'revoke'), authorityRevision: review.reviewRevision,
    }), { status: 409 })
    f.restart([{ ...devices[0], generation: 2, fingerprint: device(3).fingerprint }, devices[1]])
    const restarted = connect(f.db, f.registry)
    assert.equal(restarted.listReviewed(admin, 'a').items[0].historical, true)
    assert.deepEqual(restarted.listReviewed(admin, 'a').items[0].actions, [])
    assert.throws(() => restarted.listReviewed(viewer, 'a'), { status: 403 })
  })

  test('a pending history read fails when the verifier drops access during projection', t => {
    const f = fixture(t, devices)
    send(connect(f.db, f.registry), admin, 'open', null)
    let calls = 0
    const queue = connect(f.db, f.registry, principal => ++calls === 1 ? principal : null)
    assert.throws(() => queue.listReviewed(viewer, 'a'), { status: 403 })
    assert.equal(calls, 2)
  })
}
