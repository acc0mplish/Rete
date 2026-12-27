import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const second = { ...pc, id: 'pc2', fingerprint: 'b'.repeat(64) }
const operationId = '12345678-abcd-4abc-8abc-123456789001'
const nextId = '12345678-abcd-4abc-8abc-123456789002'
const now = Date.parse('2026-05-01T12:00:00.000Z')
const stale = { status: 409, code: 'stale-watch' }

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const dir = mkdtempSync(join(tmpdir(), 'rete-report-watch-'))
  const db = join(dir, 'registry.db')
  const registries = []
  const inspect = new DatabaseSync(db)
  t.after(() => {
    inspect.close()
    for (const registry of registries.reverse()) registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    inspect,
    open(device = pc) {
      const registry = createRegistry({
        db,
        organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
        devices: device ? [device, second] : [second],
        members: [admin, other, viewer],
      })
      registries.push(registry)
      return registry
    },
    audit() {
      return inspect.prepare('SELECT * FROM report_watch_audit ORDER BY ordinal').all()
    },
  }
}

const read = (registry, actor = admin, id = pc.id) => registry.reportWatch(actor, id)
const control = registry => registry.detail(admin, pc.id).device.reportControl
const write = (registry, action = 'start', op = operationId, actor = admin, id = pc.id) =>
  registry.reportWatch(actor, id, { action, operationId: op, revision: read(registry, actor, id).revision })
const suspend = registry =>
  registry.controlReport(admin, pc.id, { action: 'suspend', revision: control(registry).revision })
const report = (registry, sequence) => registry.report(pc.fingerprint, {
  id: pc.id, generation: pc.generation, sequence, os: 'windows', version: '1.0.0',
})

test('admin detail advertises support and registry validates access and the exact command', t => {
  const registry = setup(t).open()
  assert.equal(registry.detail(admin, pc.id).device.reportWatchSupported, true)
  assert.equal(Object.hasOwn(registry.detail(viewer, pc.id).device, 'reportWatchSupported'), false)
  assert.equal(Object.hasOwn(registry.list(admin, new URLSearchParams()).items[0], 'reportWatchSupported'), false)
  assert.throws(() => read(registry, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => read(registry, viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => read(registry, admin, 'missing'), { status: 404, code: 'not-found' })
  const revision = control(registry).revision
  assert.deepEqual(read(registry), { id: pc.id, generation: 1, revision, watch: null })
  const command = { action: 'start', operationId, revision }
  for (const body of [null, [], { ...command, extra: true }, { ...command, action: 'pause' },
    { ...command, operationId: operationId.toUpperCase() }, { ...command, revision: revision + '\n' }]) {
    assert.throws(() => registry.reportWatch(admin, pc.id, body), { status: 400, code: 'invalid-watch' })
  }
})

test('multi-admin ownership, global operation IDs and restart idempotency', t => {
  const { open, audit } = setup(t)
  const first = open()
  const waiting = write(first)
  assert.deepEqual(waiting.watch, {
    operationId, state: 'waiting', startedAt: new Date(now).toISOString(),
    expiresAt: new Date(now + 900_000).toISOString(), finishedAt: null, sequence: null, canCancel: true,
  })
  assert.deepEqual(read(first, other).watch, { ...waiting.watch, canCancel: false })
  assert.throws(() => write(first, 'start', operationId, other), stale)
  assert.throws(() => write(first, 'cancel', operationId, other), stale)
  assert.throws(() => write(first, 'start', nextId), stale)
  assert.throws(() => write(first, 'start', operationId, admin, second.id), stale)
  const restarted = open()
  assert.throws(() => restarted.reportWatch(admin, pc.id, {
    action: 'start', operationId, revision: waiting.revision,
  }), stale)
  assert.deepEqual(write(restarted).watch, waiting.watch)
  const cancelled = write(restarted, 'cancel')
  assert.deepEqual(cancelled.watch, {
    ...waiting.watch, state: 'cancelled', finishedAt: waiting.watch.startedAt, canCancel: false,
  })
  assert.deepEqual(write(restarted, 'cancel'), cancelled)
  assert.deepEqual(write(restarted), cancelled)
  t.mock.timers.setTime(now - 1)
  assert.equal(write(restarted, 'start', nextId).watch.operationId, nextId)
  assert.throws(() => write(restarted), stale)
  assert.deepEqual(audit().map(row => [row.state, row.actor]), [
    ['waiting', actorHash(admin)], ['cancelled', actorHash(admin)], ['waiting', actorHash(admin)],
  ])
})

test('movement, replacement and retirement hide old bindings and still reserve old operation IDs', t => {
  const { open } = setup(t)
  write(open())
  const moved = { ...pc, site: 's2' }
  const destination = open(moved)
  assert.equal(read(destination).watch, null)
  assert.throws(() => write(destination), stale)
  write(destination, 'start', nextId)
  const replaced = open({ ...moved, generation: 2, fingerprint: 'c'.repeat(64) })
  assert.equal(read(replaced).watch, null)
  assert.throws(() => write(replaced, 'start', nextId), stale)
  const retired = open(null)
  assert.throws(() => read(retired), { status: 404, code: 'not-found' })
})

test('only the first newly accepted sequence completes a wait', t => {
  const { open, audit } = setup(t)
  const registry = open()
  report(registry, 4)
  const { watch } = write(registry)
  for (const sequence of [4, 3]) {
    assert.throws(() => report(registry, sequence), { status: 409, code: 'invalid-sequence' })
  }
  assert.deepEqual(read(registry).watch, watch)
  t.mock.timers.setTime(now + 1)
  report(registry, 5)
  report(registry, 6)
  assert.deepEqual(read(registry).watch, {
    ...watch, state: 'received', finishedAt: new Date(now + 1).toISOString(), sequence: 5, canCancel: false,
  })
  assert.deepEqual(audit().map(row => [row.state, row.actor, row.sequence]), [
    ['waiting', actorHash(admin), null], ['received', 'system', 5],
  ])
})

for (const [offset, state] of [[900_000, 'expired'], [-1, 'interrupted']]) {
  test(`a conflicting cancellation commits a lazy ${state} transition`, t => {
    const { open, audit } = setup(t)
    const registry = open()
    const { watch, revision } = write(registry)
    t.mock.timers.setTime(now + offset)
    assert.throws(() => registry.reportWatch(admin, pc.id, { action: 'cancel', operationId, revision }), stale)
    assert.deepEqual(audit().map(row => row.state), ['waiting', state])
    assert.deepEqual(read(registry).watch, {
      ...watch, state, finishedAt: offset < 0 ? watch.startedAt : watch.expiresAt, canCancel: false,
    })
  })
}

test('suspension interrupts, with expiration taking priority at the deadline', t => {
  const registry = setup(t).open()
  write(registry)
  t.mock.timers.setTime(now + 1)
  const suspended = suspend(registry)
  assert.equal(read(registry).watch.state, 'interrupted')
  assert.equal(read(registry).watch.finishedAt, suspended.events[0].recordedAt)
  assert.throws(() => report(registry, 1), { status: 403, code: 'forbidden' })
  assert.throws(() => write(registry, 'start', nextId), stale)
  registry.controlReport(admin, pc.id, { action: 'resume', revision: suspended.revision })
  write(registry, 'start', nextId)
  t.mock.timers.setTime(now + 900_001)
  suspend(registry)
  assert.equal(read(registry).watch.state, 'expired')
})

test('audit failures roll back creation, suspension and report acceptance', t => {
  const { open, inspect, audit } = setup(t)
  const registry = open()
  const rejectAudit = () => inspect.exec(`
    CREATE TRIGGER reject_watch_audit BEFORE INSERT ON report_watch_audit
    BEGIN SELECT RAISE(ABORT, 'audit rejected'); END;
  `)
  const restoreAudit = () => inspect.exec('DROP TRIGGER reject_watch_audit')
  rejectAudit()
  assert.throws(() => write(registry), /audit rejected/)
  assert.equal(read(registry).watch, null)
  restoreAudit()
  const waiting = write(registry)
  rejectAudit()
  assert.throws(() => suspend(registry), /audit rejected/)
  assert.equal(control(registry).suspended, false)
  assert.throws(() => report(registry, 1), /audit rejected/)
  assert.deepEqual(read(registry), waiting)
  assert.equal(registry.detail(admin, pc.id).device.lastReportAt, null)
  assert.equal(audit().length, 1)
  restoreAudit()
  assert.deepEqual(report(registry, 1), { accepted: true })
  assert.equal(read(registry).watch.state, 'received')
})
