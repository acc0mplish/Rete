import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'https://issuer.test', subject: 'a', role: 'admin', sites: [] }
const other = { ...admin, id: 'other' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', sites: ['s1'] }
const device = (id, digit) => ({ id, site: 's1', generation: 1, fingerprint: digit.repeat(64), name: id })
const a = device('pc1', '1')
const b = device('pc2', '2')
const missing = { status: 404, code: 'not-found' }
const stale = { status: 409, code: 'stale-assignment' }
const forbidden = { status: 403, code: 'forbidden' }
const snapshotHash = '0097b9ad38fc281e73bd7d094608aac87802e0b7fb47382b8a455f47b276e1f1'

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-assignment-receipts-'))
  const db = join(directory, 'fleet.sqlite')
  const config = {
    db, devices: [a, b], members: [admin, other, viewer],
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
  }
  let registry
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    db,
    open(overrides = {}) {
      registry?.close()
      registry = undefined
      registry = createRegistry({ ...config, ...overrides })
      return registry
    },
  }
}

const detail = (registry, id) => registry.detail(admin, id).device
const request = (registry, ids, changes) => ({
  targets: ids.map(id => ({ id, editVersion: detail(registry, id).editVersion })),
  changes,
})

test('legacy assignment and receipt replay keep the updated-only response and original outcome order', t => {
  const fleet = fixture(t)
  let registry = fleet.open()
  assert.deepEqual(registry.assign(admin, request(registry, [a.id], { owner: 'Operator' })), { updated: 1 })
  const operationId = randomUUID()
  const body = request(registry, [b.id, a.id], { owner: 'Operator' })
  assert.deepEqual(registry.assign(admin, body, operationId), { updated: 1 })
  const receipt = registry.receipt(admin, operationId)
  assert.equal(new Date(receipt.completedAt).toISOString(), receipt.completedAt)
  assert.deepEqual(receipt, {
    operationId, completedAt: receipt.completedAt, updated: 1,
    snapshotHash,
    targets: [
      { id: b.id, generation: 1, outcome: 'updated' },
      { id: a.id, generation: 1, outcome: 'unchanged' },
    ],
  })
  assert.equal(detail(registry, b.id).history.value[0].receivedAt, receipt.completedAt)
  assert.equal(detail(registry, a.id).history.value.length, 1)

  registry = fleet.open()
  registry.assign(admin, request(registry, [b.id], { owner: 'New owner' }))
  const history = detail(registry, b.id).history
  assert.deepEqual(registry.assign(admin, structuredClone(body), operationId), { updated: 1 })
  assert.deepEqual(registry.receipt(admin, operationId), receipt)
  assert.deepEqual(detail(registry, b.id).history.value, history.value)
  assert.throws(() => registry.assign(admin, { changes: body.changes, targets: body.targets }, operationId), stale)
  assert.throws(() => registry.receipt(other, operationId), missing)
  assert.throws(() => registry.assign(other, {}, operationId), missing)
  assert.throws(() => registry.receipt(viewer, operationId), forbidden)
  assert.throws(() => registry.receipt(null, operationId), { status: 401, code: 'unauthenticated' })

  const stored = new DatabaseSync(fleet.db, { readOnly: true })
  try {
    const rows = stored.prepare('SELECT * FROM assignment_receipt').all()
    assert.equal(rows.length, 1)
    assert.doesNotMatch(JSON.stringify(rows), /Operator|New owner|issuer\.test|editVersion/)
  } finally {
    stored.close()
  }
})

test('receipt hash depends on target order and generation, independent of outcomes', t => {
  const fleet = fixture(t)
  let registry = fleet.open()
  const readAssignment = ids => {
    const operationId = randomUUID()
    registry.assign(admin, request(registry, ids, { owner: 'Operator' }), operationId)
    return registry.receipt(admin, operationId)
  }

  const initial = readAssignment([b.id, a.id])
  assert.equal(initial.updated, 2)
  assert.equal(initial.snapshotHash, snapshotHash)
  const unchanged = readAssignment([b.id, a.id])
  assert.equal(unchanged.updated, 0)
  assert.equal(unchanged.snapshotHash, snapshotHash)
  assert.equal(readAssignment([a.id, b.id]).snapshotHash,
    '9d89c47b3da987d21cac31691615218d23f32db863bab6143d07e69f8468236d')

  registry = fleet.open({ devices: [a, { ...b, generation: 2, fingerprint: '3'.repeat(64) }] })
  assert.equal(readAssignment([b.id, a.id]).snapshotHash,
    '13d07a4a7db8b1e4862e195787ed3bda4293ab54d60903f571bab06a3b4b81fc')
})

for (const [name, overrides, principal, error] of [
  ['site move', { devices: [a, { ...b, site: 's2' }] }, admin, missing],
  ['retirement', { devices: [a] }, admin, missing],
  ['replacement', { devices: [a, { ...b, generation: 2, fingerprint: '3'.repeat(64) }] }, admin, missing],
  ['scope removal', { sites: [{ id: 's2', label: 'Busan' }] }, admin, missing],
  ['principal rebinding', { members: [{ ...admin, issuer: 'https://new.test' }] },
    { ...admin, issuer: 'https://new.test' }, missing],
  ['role revocation', { members: [{ ...admin, role: 'viewer' }] }, admin, forbidden],
]) {
  test(`receipt and replay check current access after ${name} before comparing the body`, t => {
    const fleet = fixture(t)
    let registry = fleet.open()
    const operationId = randomUUID()
    registry.assign(admin, request(registry, [a.id, b.id], { owner: 'Operator' }), operationId)
    registry = fleet.open(overrides)
    assert.throws(() => registry.receipt(principal, operationId), error)
    assert.throws(() => registry.assign(principal, {}, operationId), error)
  })
}

test('conflict and failed receipt insertion leave no assignment, history or receipt writes', t => {
  const fleet = fixture(t)
  const registry = fleet.open()
  const operationId = randomUUID()
  const body = request(registry, [a.id, b.id], { tags: ['Managed'] })
  const staleBody = { ...body, targets: [body.targets[0], { id: b.id, editVersion: '0'.repeat(64) }] }
  assert.throws(() => registry.assign(admin, staleBody, operationId), stale)
  assert.throws(() => registry.receipt(admin, operationId), missing)
  assert.throws(() => registry.assign(admin, body, operationId + '\n'), { status: 400, code: 'invalid-assignment' })

  const setup = new DatabaseSync(fleet.db)
  try {
    setup.exec(`
      CREATE TRIGGER reject_receipt BEFORE INSERT ON assignment_receipt
      BEGIN SELECT RAISE(ABORT, 'receipt insertion failed'); END;
    `)
    assert.throws(() => registry.assign(admin, body, operationId), /receipt insertion failed/)
    assert.throws(() => registry.receipt(admin, operationId), missing)
    for (const { id, editVersion } of body.targets) {
      const saved = detail(registry, id)
      assert.equal(saved.editVersion, editVersion)
      assert.deepEqual(saved.tags, [])
      assert.deepEqual(saved.history.value, [])
    }
    setup.exec('DROP TRIGGER reject_receipt')
    assert.deepEqual(registry.assign(admin, body, operationId), { updated: 2 })
    assert.equal(registry.receipt(admin, operationId).updated, 2)

    const unchangedId = randomUUID()
    assert.deepEqual(registry.assign(admin, request(registry, [a.id], body.changes), unchangedId), { updated: 0 })
    assert.deepEqual(registry.receipt(admin, unchangedId).targets, [
      { id: a.id, generation: 1, outcome: 'unchanged' },
    ])
  } finally {
    setup.close()
  }
})
