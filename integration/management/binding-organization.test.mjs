import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const device = { id: 'pc-a', name: 'PC A', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const organizationMismatch = { status: 400, code: 'organization-mismatch' }
const unavailable = { status: 503, code: 'unavailable' }
const bindingTables = ['organization', 'installation', 'used_certificate', 'assignment']

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-binding-organization-'))
  const path = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    db,
    start(organizationId = 'org') {
      createRegistry({
        db: path, organization: { id: organizationId, label: 'Fleet' },
        devices: [device], sites: [{ id: device.site, label: 'Seoul' }], members: [],
      }).close()
    },
    snapshot() {
      const schema = db.prepare('SELECT * FROM sqlite_schema ORDER BY type, name').all()
      const tables = new Set(schema.filter(row => row.type === 'table').map(row => row.name))
      const bindings = bindingTables.filter(table => tables.has(table))
        .map(table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all())
      return { schema, bindings }
    },
  }
}

for (const [label, damage, expected, organizations] of [
  ['organization row', 'DELETE FROM organization', organizationMismatch, ['org', 'other-org']],
  ['organization table', 'DROP TABLE organization', organizationMismatch, ['org', 'other-org']],
  ['installation table', 'DROP TABLE installation', unavailable, ['org']],
  ['used_certificate table', 'DROP TABLE used_certificate', unavailable, ['org']],
]) {
  test(`registry rejects missing ${label} and preserves the database`, t => {
    const f = fixture(t)
    f.start()
    f.db.exec(damage)
    const before = f.snapshot()
    for (const organization of organizations) {
      assert.throws(() => f.start(organization), expected, organization)
      assert.deepEqual(f.snapshot(), before)
    }
  })
}

test('empty registry binds its organization and preserves bindings on restart', t => {
  const f = fixture(t)
  f.start()
  assert.equal(f.db.prepare('SELECT id FROM organization WHERE singleton = 1').get().id, 'org')
  assert.equal(f.db.prepare('SELECT fingerprint FROM installation WHERE id = ?').get(device.id).fingerprint,
    device.fingerprint)
  const before = f.snapshot()
  f.start()
  assert.deepEqual(f.snapshot(), before)
})

test('registry recreates assignments on restart from a database without the assignment table', t => {
  const f = fixture(t)
  f.start()
  f.db.exec('DROP TABLE assignment')
  const before = f.snapshot()
  f.start()
  assert.deepEqual(f.snapshot().bindings.slice(0, 3), before.bindings)
  const { site, generation } = f.db.prepare('SELECT site, generation FROM assignment WHERE id = ?').get(device.id)
  assert.deepEqual({ site, generation }, { site: device.site, generation: device.generation })
})
