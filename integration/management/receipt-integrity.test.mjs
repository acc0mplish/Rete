import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'https://issuer.test', subject: 'alice', role: 'admin', sites: [] }
const sites = [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }]
const devices = sites.flatMap(({ id: site }, index) =>
  [1, 2].map(n => ({
    id: `pc${index * 2 + n}`, name: `PC ${index * 2 + n}`, site, generation: 1,
    fingerprint: String(index * 2 + n).repeat(64),
  })))
const operation = n => `00000000-0000-4000-8000-${String(n).padStart(12, '0')}`
const missing = { status: 404, code: 'not-found' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-receipt-integrity-'))
  const db = join(directory, 'fleet.sqlite')
  const stored = new DatabaseSync(db)
  let registry
  t.after(() => {
    registry?.close()
    stored.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const open = () => {
    registry?.close()
    registry = createRegistry({
      db, devices, sites, members: [admin], organization: { id: 'org', label: 'Organization' },
    })
  }
  open()
  const device = id => registry.detail(admin, id).device
  const body = (ids, changes) => ({
    targets: ids.map(id => ({ id, editVersion: device(id).editVersion })),
    changes,
  })
  const assign = (body, id) => registry.assign(admin, body, id)
  return {
    open, stored, device, body, assign,
    save(n, ids = ['pc1', 'pc2']) {
      const id = operation(n)
      const request = body(ids, { owner: 'Operator' })
      return { id, result: assign(request, id), replay: () => assign(request, id) }
    },
    detail: id => registry.receipt(admin, id),
    list: (query = '') => registry.receipts(admin, new URLSearchParams(query)),
  }
}

const targetsFor = (db, id) => JSON.parse(
  db.prepare('SELECT targets FROM assignment_receipt WHERE operation_id = ?').get(id).targets,
)

test('ignored receipt insertion rolls back assignments, tags and history and permits retry', t => {
  const { stored, device, body, assign, detail, list } = fixture(t)
  const id = operation(1)
  const request = body(['pc1', 'pc2'], { owner: 'Operator', tags: ['Managed'] })
  const before = request.targets.map(({ id }) => device(id))
  stored.exec(`
    CREATE TRIGGER ignore_receipt BEFORE INSERT ON assignment_receipt
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => assign(request, id), error => error instanceof Error && error.status === undefined)
  for (const [index, { id }] of request.targets.entries()) {
    const current = device(id)
    for (const field of ['owner', 'tags', 'editVersion']) {
      assert.deepEqual(current[field], before[index][field])
    }
    assert.deepEqual(current.history.value, before[index].history.value)
  }
  assert.throws(() => detail(id), missing)
  assert.equal(list().total, 0)
  stored.exec('DROP TRIGGER ignore_receipt')
  assert.deepEqual(assign(request, id), { updated: 2 })
  assert.deepEqual(assign(request, id), { updated: 2 })
  assert.equal(detail(id).targets.length, 2)
  assert.equal(list().total, 1)
  assert.equal(device('pc1').history.value.length, 1)
  assert.deepEqual(device('pc2').tags, ['Managed'])
})

test('restart isolates malformed receipts and preserves valid current and pre-migration rows', t => {
  const { open, stored, save, detail, list, body, assign } = fixture(t)
  const legacy = save(1)
  stored.exec('ALTER TABLE assignment_receipt DROP COLUMN target_count')
  open()
  assert.equal(stored.prepare('SELECT target_count FROM assignment_receipt').get().target_count, null)
  const healthy = save(2)
  const otherSite = save(3, ['pc3', 'pc4'])
  const independentBinding = targetsFor(stored, otherSite.id)[0]
  const invalidTargets = [
    ['malformed JSON', () => '{'],
    ['non-array', rows => rows[0]],
    ['empty targets', () => []],
    ['too many targets', ([a, b]) => [a, b, ...Array.from({ length: 99 }, () => a)]],
    ['non-object target', ([, b]) => [null, b]],
    ['missing key', ([{ binding, ...a }, b]) => [a, b]],
    ['extra key', ([a, b]) => [{ ...a, extra: true }, b]],
    ['duplicate ID', ([a, b]) => [a, { ...b, id: a.id }]],
    ['duplicate binding', ([a, b]) => [a, { ...b, binding: a.binding }]],
    ['invalid binding UUID', ([a, b]) => [{ ...a, binding: 'bad-binding' }, b]],
    ['different binding UUID', ([a, b]) => [{ ...a, binding: independentBinding.binding }, b]],
    ['invalid outcome', ([a, b]) => [{ ...a, outcome: 'skipped' }, b]],
    ['updated mismatch', ([a, b]) => [{ ...a, outcome: 'updated' }, b]],
    ['unchanged target removed', ([a]) => [a]],
    ['unsafe generation', ([a, b]) => [{ ...a, generation: 2 ** 53 }, b]],
    ['altered generation', ([a, b]) => [{ ...a, generation: a.generation + 1 }, b]],
    ['mixed sites', ([a]) => [a, { ...independentBinding, outcome: 'unchanged' }]],
  ]
  const setTargets = stored.prepare('UPDATE assignment_receipt SET targets = ? WHERE operation_id = ?')
  const rejected = []
  for (const [label, corrupt] of invalidTargets) {
    const receipt = save(rejected.length + 4)
    const targets = corrupt(targetsFor(stored, receipt.id))
    setTargets.run(typeof targets === 'string' ? targets : JSON.stringify(targets), receipt.id)
    rejected.push({ ...receipt, label })
  }

  for (const [label, mutation] of [
    ['unsafe updated', 'updated = 9223372036854775807'],
    ['unsafe target count', 'target_count = 9223372036854775807'],
    ['bad completion time', "completed_at = '2026-12-27T00:00:00Z'"],
    ['bad request hash', "request_hash = 'bad'"],
    ['different actor', "actor_hash = printf('%064d', 0)"],
  ]) {
    const receipt = save(rejected.length + 4)
    stored.prepare(`UPDATE assignment_receipt SET ${mutation} WHERE operation_id = ?`).run(receipt.id)
    rejected.push({ ...receipt, label })
  }
  const invalidId = save(rejected.length + 4).id
  stored.prepare("UPDATE assignment_receipt SET operation_id = 'invalid' WHERE operation_id = ?").run(invalidId)
  open()

  const first = list()
  assert.equal(first.total, 3)
  assert.deepEqual(first.items.map(item => item.operationId).sort(), [legacy.id, healthy.id, otherSite.id])
  for (const receipt of [legacy, healthy, otherSite]) {
    assert.deepEqual(receipt.replay(), receipt.result)
    assert.equal(detail(receipt.id).updated, receipt.result.updated)
  }
  for (const { id, replay, label } of rejected) {
    assert.throws(() => detail(id), missing, label)
    assert.throws(replay, missing, label)
    assert.throws(() => assign(body(['pc1'], { owner: 'Replacement' }), id), missing, label)
  }
  assert.throws(() => detail('invalid'), missing)
  assert.equal(list().total, 3)
})

test('invalidating a receipt expires an otherwise live cursor in the same process', t => {
  const { stored, save, list } = fixture(t)
  const ids = Array.from({ length: 22 }, (_, index) => save(index + 1).id)
  const first = list()
  assert.equal(first.total, 22)
  assert.equal(first.items.length, 20)
  assert.ok(first.nextCursor)
  const cursor = `cursor=${first.nextCursor}`
  assert.equal(list(cursor).items.length, 2)

  stored.prepare("UPDATE assignment_receipt SET targets = '{' WHERE operation_id = ?").run(ids[0])
  assert.throws(() => list(cursor), { status: 400, code: 'cursor-expired' })
  const fresh = list()
  assert.equal(fresh.total, 21)
  assert.ok(fresh.nextCursor)
  assert.deepEqual(
    [...fresh.items, ...list(`cursor=${fresh.nextCursor}`).items].map(item => item.operationId).sort(),
    ids.slice(1),
  )
})
