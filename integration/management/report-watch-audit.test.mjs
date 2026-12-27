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
const now = Date.parse('2026-05-01T12:00:00.000Z')
const operation = number => `12345678-abcd-4abc-8abc-${String(number).padStart(12, '0')}`
const expired = { status: 400, code: 'cursor-expired' }

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now })
  const dir = mkdtempSync(join(tmpdir(), 'rete-report-watch-audit-'))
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
    accesses: () => inspect.prepare('SELECT * FROM report_watch_audit_access ORDER BY rowid').all(),
  }
}

const read = (registry, params, member = admin, id = pc.id) =>
  registry.reportWatchAudit(member, id, new URLSearchParams(params))
const control = registry => registry.detail(admin, pc.id).device.reportControl
const write = (registry, action, number, member = admin, id = pc.id) =>
  registry.reportWatch(member, id, {
    action, operationId: operation(number), revision: registry.reportWatch(member, id).revision,
  })
const report = registry => registry.report(pc.fingerprint, {
  id: pc.id, generation: pc.generation, sequence: 1, os: 'windows', version: '1.0.0',
})

function seedPage(registry) {
  for (let number = 1; number <= 10; number++) {
    write(registry, 'start', number)
    write(registry, 'cancel', number)
  }
  write(registry, 'start', 11)
}

test('projects stored transitions in insertion order and intersects filters for each administrator', t => {
  const { open, accesses } = setup(t)
  const registry = open()
  assert.equal(registry.me(admin).reportWatchAuditSupported, true)
  assert.equal(Object.hasOwn(registry.me(viewer), 'reportWatchAuditSupported'), false)
  write(registry, 'start', 1)
  write(registry, 'cancel', 1)
  t.mock.timers.setTime(now - 1)
  write(registry, 'start', 2, other)
  report(registry)
  const timestamp = new Date(now).toISOString()
  const earlier = new Date(now - 1).toISOString()
  const items = [
    { operationId: operation(2), state: 'received', actor: 'system', recordedAt: earlier, sequence: 1 },
    { operationId: operation(2), state: 'waiting', actor: 'admin', recordedAt: earlier, sequence: null },
    { operationId: operation(1), state: 'cancelled', actor: 'self', recordedAt: timestamp, sequence: null },
    { operationId: operation(1), state: 'waiting', actor: 'self', recordedAt: timestamp, sequence: null },
  ]
  assert.deepEqual(read(registry), {
    scopeRevision: registry.me(admin).scopeRevision, id: pc.id, generation: 1, revision: control(registry).revision,
    total: 4, items, nextCursor: null,
  })
  assert.deepEqual(read(registry, { operationId: operation(1), state: 'cancelled' }, other).items,
    [{ ...items[2], actor: 'admin' }])
  assert.equal(read(registry, { operationId: operation(2), state: 'waiting' }, other).items[0].actor, 'self')
  assert.equal(read(registry, { operationId: operation(2), state: 'cancelled' }).total, 0)
  assert.deepEqual({ ...accesses()[1] }, {
    actor_hash: actorHash(other), organization_id: 'org', site_id: 's1', id: pc.id, generation: 1,
    operation_id: operation(1), state: 'cancelled', recorded_at: earlier, result: 'ok', returned_count: 1,
  })
})

test('requires an administrator and hides other devices and obsolete bindings', t => {
  const { open, accesses } = setup(t)
  const first = open()
  assert.throws(() => read(first, undefined, null), { status: 401, code: 'unauthenticated' })
  assert.throws(() => read(first, 'state=', viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => read(first, undefined, { ...admin, subject: 'wrong' }), { status: 403, code: 'no-membership' })
  assert.throws(() => read(first, undefined, admin, 'missing'), { status: 404, code: 'not-found' })
  assert.equal(accesses().length, 0)
  write(first, 'start', 1)
  assert.equal(read(first, { operationId: operation(1) }, admin, second.id).total, 0)
  const moved = open({ ...pc, site: 's2' })
  assert.equal(read(moved, { operationId: operation(1) }).total, 0)
  assert.equal(accesses()[1].site_id, 's2')
  write(moved, 'start', 2)
  assert.equal(read(moved).total, 1)
  const replaced = open({ ...pc, site: 's2', generation: 2, fingerprint: 'c'.repeat(64) })
  assert.equal(read(replaced, { operationId: operation(2) }).total, 0)
  assert.equal(accesses()[3].generation, 2)
  assert.ok(accesses().every(row => row.operation_id === null))
  assert.throws(() => read(open(null)), { status: 404, code: 'not-found' })
})

test('paginates 20+1 and binds cursors to subject, device, filters, results, revision and startup', t => {
  const { open, accesses } = setup(t)
  const registry = open()
  seedPage(registry)
  const first = read(registry)
  assert.equal(first.total, 21)
  assert.equal(first.items.length, 20)
  assert.equal(first.items[0].operationId, operation(11))
  assert.ok(first.nextCursor.length <= 512)
  const cursor = first.nextCursor
  const last = read(registry, { cursor })
  assert.equal(last.total, 21)
  assert.equal(last.nextCursor, null)
  assert.deepEqual(last.items.map(item => [item.operationId, item.state]), [[operation(1), 'waiting']])
  assert.throws(() => read(registry, { cursor }, other), expired)
  assert.throws(() => read(registry, { cursor }, admin, second.id), expired)
  assert.throws(() => read(registry, { cursor, state: 'waiting' }), expired)
  assert.throws(() => read(registry, { cursor: 'x' + cursor }), expired)
  assert.throws(() => read(registry, { cursor: 'x'.repeat(513) }), expired)
  t.mock.timers.setTime(now + 300_000)
  assert.throws(() => read(registry, { cursor }), expired)

  const beforeReport = read(registry)
  report(registry)
  assert.equal(control(registry).revision, beforeReport.revision)
  assert.throws(() => read(registry, { cursor: beforeReport.nextCursor }), expired)
  const afterReport = read(registry)
  assert.equal(afterReport.items[0].state, 'received')
  registry.controlReport(admin, pc.id, { action: 'suspend', revision: afterReport.revision })
  assert.throws(() => read(registry, { cursor: afterReport.nextCursor }), expired)
  const beforeRestart = read(registry)
  const restarted = open()
  assert.notEqual(restarted.me(admin).scopeRevision, beforeRestart.scopeRevision)
  assert.throws(() => read(restarted, { cursor: beforeRestart.nextCursor }), expired)
  assert.equal(accesses()[1].returned_count, 1)
  assert.ok(accesses().filter(row => row.result === 'cursor-expired').every(row => row.returned_count === 0))
})

test('commits error access records with scoped filters and blocks on audit insertion failure', t => {
  const { open, inspect, accesses } = setup(t)
  const registry = open()
  write(registry, 'start', 1)
  write(registry, 'start', 2, admin, second.id)
  for (const query of ['state=', 'cursor=', 'operationId=', 'state=waiting&state=waiting',
    'cursor=x&cursor=y', `operationId=${operation(1)}&operationId=${operation(2)}`,
    'unsupported=raw', 'state=done', { operationId: operation(1).toUpperCase() }]) {
    assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' })
  }
  const invalid = accesses()
  assert.equal(invalid.length, 9)
  assert.ok(invalid.every(row => row.result === 'invalid-query' &&
    row.returned_count === 0 && row.operation_id === null && row.state === null))
  for (const number of [1, 2, 3]) {
    assert.throws(() => read(registry, { operationId: operation(number), state: 'waiting', cursor: 'raw' }), expired)
  }
  assert.deepEqual(accesses().slice(-3).map(row => [row.result, row.operation_id, row.state]), [
    ['cursor-expired', operation(1), 'waiting'],
    ['cursor-expired', null, 'waiting'],
    ['cursor-expired', null, 'waiting'],
  ])
  inspect.exec(`
    CREATE TRIGGER reject_access AFTER INSERT ON report_watch_audit_access
    BEGIN SELECT RAISE(FAIL, 'access audit rejected'); END;
  `)
  for (const query of [undefined, 'state=', 'cursor=raw']) {
    assert.throws(() => read(registry, query), /access audit rejected/)
  }
  assert.equal(accesses().length, 12)
})

test('audit reads leave waits untouched and report stored expiry and interruption times', t => {
  const { open, inspect } = setup(t)
  const registry = open()
  write(registry, 'start', 1)
  t.mock.timers.setTime(now + 900_001)
  assert.deepEqual(read(registry).items.map(item => item.state), ['waiting'])
  assert.equal(inspect.prepare('SELECT state FROM report_watch').get().state, 'waiting')
  registry.reportWatch(admin, pc.id)
  assert.deepEqual(read(registry, { state: 'expired' }).items, [{
    operationId: operation(1), state: 'expired', actor: 'system',
    recordedAt: new Date(now + 900_001).toISOString(), sequence: null,
  }])
  write(registry, 'start', 2)
  t.mock.timers.setTime(now)
  assert.deepEqual(read(registry, { operationId: operation(2) }).items.map(item => item.state), ['waiting'])
  registry.reportWatch(admin, pc.id)
  assert.deepEqual(read(registry, { state: 'interrupted' }).items, [{
    operationId: operation(2), state: 'interrupted', actor: 'system',
    recordedAt: new Date(now).toISOString(), sequence: null,
  }])
})
