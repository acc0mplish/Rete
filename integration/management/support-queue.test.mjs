import assert from 'node:assert/strict'
import { once } from 'node:events'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads'
import { createRegistry } from './registry.mjs'
import { createSupportQueue } from './registry/support-queue.mjs'
import { admin, device, fixture, viewer } from './tests/relay-alerts-fixture.mjs'

const devices = [device(1), device(2, 20, 'b')]
const contender = { ...viewer, id: 'contender', subject: 'contender' }
const config = {
  devices, members: [admin, viewer, contender],
  organization: { id: 'org', label: 'Fleet' },
  sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
}

function queue(db, registry) {
  return createSupportQueue({
    db, registry, organizationId: 'org', synthetic: true,
    verifyContext(actor) {
      return {
        actor, synthetic: true, organizationId: 'org', revision: 'current',
        role: actor.id === admin.id ? 'dispatcher' : 'operator',
        scopeRevision: registry.me(actor).scopeRevision,
      }
    },
  })
}

function command(action, revision, site = 'a', deviceId = 'pc-1') {
  return { action, revision, site, deviceId, generation: 1, authorityRevision: 'current' }
}

function claim(support, actor, request) {
  try {
    return { result: support.mutate(actor, request) }
  } catch (error) {
    return { error: error.code }
  }
}

if (!isMainThread) {
  const registry = createRegistry({ ...config, db: workerData.file })
  const db = new DatabaseSync(workerData.file)
  db.exec('PRAGMA busy_timeout = 5000')
  const support = queue(db, registry)
  parentPort.once('message', ({ request, start }) => {
    const latch = new Int32Array(start)
    parentPort.postMessage('ready')
    Atomics.wait(latch, 0, 0)
    const outcome = claim(support, contender, request)
    db.close()
    registry.close()
    parentPort.postMessage(outcome)
  })
} else {
  test('two connections concurrently claim one revision and commit exactly one assignment', async t => {
    const f = fixture(t, devices)
    const { file } = f.db.prepare('PRAGMA database_list').get()
    const registry = createRegistry({ ...config, db: file })
    t.after(() => registry.close())
    f.db.exec('PRAGMA busy_timeout = 5000')
    const support = queue(f.db, registry)
    const opened = support.mutate(admin, command('open', null))
    const request = command('claim', opened.revision)
    const worker = new Worker(new URL(import.meta.url), { workerData: { file }, execArgv: [] })
    t.after(() => worker.terminate())
    const latch = new Int32Array(new SharedArrayBuffer(4))
    const ready = once(worker, 'message')
    worker.postMessage({ request, start: latch.buffer })
    assert.deepEqual(await ready, ['ready'])
    const reply = once(worker, 'message')
    Atomics.store(latch, 0, 1)
    Atomics.notify(latch, 0)
    const local = claim(support, viewer, request)
    const [remote] = await reply
    const outcomes = [local, remote]
    assert.equal(outcomes.filter(outcome => outcome.result?.assignedToYou === true).length, 1)
    assert.deepEqual(outcomes.filter(outcome => outcome.error), [{ error: 'stale-support' }])
    assert.equal(support.list(viewer, 'a')[0].assigned, true)
    assert.equal(f.db.prepare("SELECT count(*) AS count FROM support_receipt WHERE action = 'claim'").get().count, 1)
  })

  test('queue hides other sites, rejects extra fields and rolls back a failed audit write', t => {
    const f = fixture(t, devices)
    const support = queue(f.db, f.registry)
    assert.throws(() => createSupportQueue({
      db: f.db, registry: f.registry, organizationId: 'org', verifyContext: () => null,
    }), { status: 403 })
    const hidden = support.mutate(admin, command('open', null, 'b', 'pc-2'))
    assert.deepEqual(support.list(admin, 'b'), [hidden])
    assert.deepEqual(support.list(viewer, 'a'), [])
    assert.throws(() => support.list(viewer, 'b'), { status: 404, code: 'not-found' })
    for (const id of ['pc-2', 'nonexistent']) {
      assert.throws(() => support.mutate(viewer, command('claim', hidden.revision, 'b', id)),
        { status: 404, code: 'not-found' })
    }
    assert.throws(() => support.mutate(viewer, command('claim', hidden.revision, 'a', 'pc-2')),
      { status: 404, code: 'not-found' })
    assert.throws(() => support.mutate(admin, { ...command('open', null), capture: true }), { status: 400 })
    const opened = support.mutate(admin, command('open', null))
    f.db.exec(`
      CREATE TRIGGER reject_support_receipt BEFORE INSERT ON support_receipt
      WHEN NEW.action = 'claim' BEGIN SELECT RAISE(ABORT, 'fixture'); END;
    `)
    assert.throws(() => support.mutate(viewer, command('claim', opened.revision)), { status: 503 })
    assert.deepEqual(support.list(viewer, 'a'), [opened])
    f.db.exec('DROP TRIGGER reject_support_receipt')
    assert.equal(support.mutate(viewer, command('claim', opened.revision)).assigned, true)
  })
}
