import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'https://issuer.test', subject: 'alice', role: 'admin', sites: [] }
const other = { ...admin, id: 'other' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', sites: ['s1'] }
const a = { id: 'pc1', site: 's1', generation: 1, fingerprint: '1'.repeat(64), name: 'PC 1' }
const b = { ...a, id: 'pc2', fingerprint: '2'.repeat(64), name: 'PC 2' }
const sites = [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }]
const invalid = { status: 400, code: 'invalid-query' }
const expired = { status: 400, code: 'cursor-expired' }
const missing = { status: 404, code: 'not-found' }
const operation = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-receipt-history-'))
  const db = join(directory, 'fleet.sqlite')
  const stored = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    stored.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const open = (overrides = {}) => {
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, devices: [a, b], sites, members: [admin, other, viewer],
      organization: { id: 'org', label: 'Organization' }, ...overrides,
    })
    return registry
  }
  open()
  return {
    open, stored,
    list: (query = '', member = admin) => registry.receipts(member, new URLSearchParams(query)),
    detail: (id, member = admin) => registry.receipt(member, id),
    assign(n, devices, member = admin) {
      const body = {
        targets: devices.map(({ id }) => ({ id, editVersion: registry.detail(member, id).device.editVersion })),
        changes: { owner: 'private owner' },
      }
      const id = operation(n)
      const result = registry.assign(member, body, id)
      return { id, body, result, replay: () => registry.assign(member, body, id) }
    },
  }
}

test('receipt history validates queries, intersects filters and pages stable summaries', t => {
  const fleet = fixture(t)
  t.mock.method(Date, 'now', () => Date.parse('2026-12-27T00:00:00.000Z'))
  for (let n = 21; n >= 1; n--) fleet.assign(n, n === 1 ? [b, a] : [a])
  fleet.assign(22, [b], other)
  fleet.stored.exec("UPDATE assignment_receipt SET completed_at = '2026-12-26T00:00:00.000Z'")
  fleet.stored.prepare('UPDATE assignment_receipt SET completed_at = ? WHERE operation_id = ?')
    .run('2026-12-27T00:00:00.000Z', operation(21))

  const first = fleet.list()
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(item => item.operationId),
    [operation(21), ...Array.from({ length: 19 }, (_, i) => operation(i + 1))])
  const cursor = `cursor=${first.nextCursor}`
  const second = fleet.list(cursor)
  assert.equal(second.scopeRevision, first.scopeRevision)
  assert.equal(second.total, 21)
  assert.equal(second.nextCursor, null)
  assert.deepEqual(second.items.map(item => item.operationId), [operation(20)])

  const detail = fleet.detail(operation(1))
  assert.deepEqual(fleet.list(`device=pc2&operationId=${operation(1)}`).items, [{
    operationId: detail.operationId, completedAt: detail.completedAt, targetCount: 2,
    updated: detail.updated, snapshotHash: detail.snapshotHash,
  }])
  assert.equal(fleet.list(`device=pc2&operationId=${operation(2)}`).total, 0)
  assert.equal(fleet.list('device=PC2').total, 0)
  assert.equal(fleet.list('', other).total, 1)
  assert.throws(() => fleet.detail(operation(1), other), missing)
  assert.throws(() => fleet.list('', viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => fleet.list('', null), { status: 401, code: 'unauthenticated' })
  for (const query of ['unknown=x', 'device=', 'operationId=', 'cursor=', 'device=pc1&device=pc1',
    'device=pc1%0A', 'device=pc%201', 'operationId=bad', `operationId=${operation(1)}%0A`]) {
    assert.throws(() => fleet.list(query), invalid)
  }
  assert.throws(() => fleet.list(`device=pc1&${cursor}`), expired)
  assert.throws(() => fleet.list(cursor, other), expired)
  assert.throws(() => fleet.list(`cursor=x${first.nextCursor}`), expired)
  Date.now.mock.mockImplementation(() => Date.parse('2026-12-27T00:05:00.000Z'))
  assert.throws(() => fleet.list(cursor), expired)
  Date.now.mock.mockImplementation(() => Date.parse('2026-12-27T00:00:00.000Z'))
  fleet.assign(23, [a])
  assert.throws(() => fleet.list(cursor), expired)
})

test('receipt history drops entire work after membership and binding changes', t => {
  const fleet = fixture(t)
  fleet.assign(1, [a, b])
  fleet.assign(2, [a])
  const rebound = { ...admin, subject: 'new-subject' }
  fleet.open({ members: [rebound] })
  assert.equal(fleet.list('', rebound).total, 0)
  assert.throws(() => fleet.detail(operation(1), rebound), missing)
  fleet.open({ sites: [sites[1]] })
  assert.equal(fleet.list().total, 0)

  fleet.open({ devices: [a, { ...b, site: 's2' }] })
  assert.deepEqual(fleet.list('device=pc1').items.map(item => item.operationId), [operation(2)])
  assert.throws(() => fleet.detail(operation(1)), missing)
  fleet.open()
  assert.equal(fleet.list('device=pc2').total, 0)

  fleet.assign(3, [a, b])
  fleet.open({ devices: [a] })
  assert.equal(fleet.list().total, 1)
  fleet.open({ devices: [a, { ...b, generation: 2, fingerprint: '3'.repeat(64) }] })
  assert.equal(fleet.list().total, 1)
  assert.throws(() => fleet.detail(operation(3)), missing)
})

test('only successful GET reads are audited and audit failure blocks list and detail', t => {
  const fleet = fixture(t)
  const assignment = fleet.assign(1, [a])
  const { stored } = fleet
  const rows = () => stored.prepare('SELECT * FROM assignment_receipt_audit ORDER BY rowid').all()
  assert.deepEqual(assignment.replay(), assignment.result)
  assert.throws(() => fleet.detail(operation(2)), missing)
  assert.equal(rows().length, 0)
  stored.exec(`
    CREATE TRIGGER reject_audit BEFORE INSERT ON assignment_receipt_audit
    BEGIN SELECT RAISE(ABORT, 'audit insertion failed'); END;
  `)
  assert.throws(() => fleet.list(), /audit insertion failed/)
  assert.throws(() => fleet.detail(assignment.id), /audit insertion failed/)
  assert.equal(rows().length, 0)
  assert.deepEqual(assignment.replay(), assignment.result)
  stored.exec('DROP TRIGGER reject_audit')

  assert.equal(fleet.list('device=pc1').total, 1)
  assert.equal(fleet.list('device=pc2').total, 0)
  assert.equal(fleet.detail(assignment.id).updated, assignment.result.updated)
  const auditRows = rows()
  assert.deepEqual(auditRows.map(({ received_at, ...row }) => {
    assert.equal(new Date(received_at).toISOString(), received_at)
    return row
  }), [
    { actor: 'admin', organization_id: 'org', action: 'list', operation_id: null, returned_count: 1 },
    { actor: 'admin', organization_id: 'org', action: 'list', operation_id: null, returned_count: 0 },
    { actor: 'admin', organization_id: 'org', action: 'detail', operation_id: assignment.id, returned_count: 1 },
  ])
  assert.doesNotMatch(JSON.stringify(auditRows), /issuer|alice|pc1|private owner|binding|fingerprint|hash|cursor/)
})
