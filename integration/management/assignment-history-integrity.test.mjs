import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }
const devices = ['a', 'b'].map(key => ({
  id: `pc-${key}`, site: 's1', name: key, generation: 1, fingerprint: key.repeat(64),
}))
const tables = ['assignment', 'assignment_tags', 'assignment_history', 'assignment_receipt']

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-assignment-history-'))
  const path = join(directory, 'registry.sqlite')
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db: path, devices, members: [admin], sites: [{ id: 's1', label: 'Seoul' }],
    organization: { id: 'org', label: 'Fleet' },
  })
  db = new DatabaseSync(path)
  return {
    db,
    request: changes => ({
      changes,
      targets: devices.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    }),
    save: (body, operationId) => registry.assign(admin, body, operationId),
    receipt: operationId => registry.receipt(admin, operationId),
    snapshot: () => tables.map(table =>
      db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }))),
  }
}

for (const [label, event, mutation] of [
  ['history deletion', 'assignment_history',
    'DELETE FROM assignment_history WHERE sequence = NEW.sequence'],
  ['history actor replacement', 'assignment_history',
    "UPDATE assignment_history SET actor = 'another-actor' WHERE sequence = NEW.sequence"],
  ['history corruption during receipt insertion', 'assignment_receipt',
    `UPDATE assignment_history SET fields = '["owner"]'
     WHERE sequence = (SELECT MAX(sequence) FROM assignment_history WHERE id = 'pc-a')`],
]) {
  test(`assignment rejects ${label} and accepts the same request after rollback`, t => {
    const f = fixture(t)
    const baselineOperationId = randomUUID()
    assert.deepEqual(f.save(f.request({ group: 'A', tags: ['Before'] }), baselineOperationId), { updated: 2 })
    const before = f.snapshot()
    const baselineReceipt = f.receipt(baselineOperationId)
    const operationId = randomUUID()
    const request = f.request({ group: 'B', tags: ['After'] })

    f.db.exec(`CREATE TRIGGER corrupt_history AFTER INSERT ON ${event} BEGIN ${mutation}; END;`)
    assert.throws(() => f.save(request, operationId), error => error instanceof Error && error.status === undefined)
    assert.deepEqual(f.snapshot(), before)
    assert.throws(() => f.receipt(operationId), { status: 404, code: 'not-found' })

    f.db.exec('DROP TRIGGER corrupt_history')
    assert.deepEqual(f.save(request, operationId), { updated: 2 })
    const committed = f.snapshot()
    const [assignments, tags, history, receipts] = committed
    const receipt = f.receipt(operationId)
    assert.deepEqual(assignments, before[0].map(row => ({ ...row, group: 'B', version: row.version + 1 })))
    assert.deepEqual(tags, before[1].map(row => ({ ...row, tags: '["After"]' })))
    assert.deepEqual(history.slice(0, before[2].length), before[2])
    assert.deepEqual(history.slice(before[2].length).map(({ sequence, ...row }) => ({ ...row })),
      assignments.map(({ binding, id, generation }) => ({
        binding, id, generation, actor: admin.id, received_at: receipt.completedAt, fields: '["group","tags"]',
      })))
    assert.equal(receipts.length, before[3].length + 1)
    assert.deepEqual(f.receipt(baselineOperationId), baselineReceipt)
    assert.deepEqual(receipt.targets, devices.map(({ id, generation }) => ({ id, generation, outcome: 'updated' })))
    assert.deepEqual(f.save(request, operationId), { updated: 2 })
    assert.deepEqual(f.snapshot(), committed)
  })
}
