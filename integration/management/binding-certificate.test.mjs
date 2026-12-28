import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const original = { id: 'pc1', name: 'Office', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const replacement = { ...original, generation: 2, fingerprint: 'b'.repeat(64) }
const reuse = { ...original, id: 'pc2' }
const extraFingerprint = 'c'.repeat(64)
const unavailable = { status: 503, code: 'unavailable' }
const invalidBinding = { status: 400, code: 'invalid-device-binding' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-binding-certificate-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'registry.sqlite')
  const config = {
    db,
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }],
    members: [],
  }
  function start(devices) {
    createRegistry({ ...config, devices }).close()
  }
  function withDatabase(operation) {
    const database = new DatabaseSync(db)
    try {
      return operation(database)
    } finally {
      database.close()
    }
  }
  start([original])
  return {
    start,
    sql: statement => withDatabase(database => database.exec(statement)),
    snapshot: () => withDatabase(database => ({
      certificates: database.prepare('SELECT fingerprint FROM used_certificate ORDER BY fingerprint')
        .all().map(row => row.fingerprint),
      installations: database.prepare('SELECT * FROM installation ORDER BY id').all(),
      assignments: database.prepare('SELECT * FROM assignment ORDER BY id').all(),
    })),
  }
}

for (const active of [true, false]) {
  test(`startup rejects missing certificate history for an ${active ? 'active' : 'inactive'} device`, t => {
    const { start, sql, snapshot } = fixture(t)
    const devices = active ? [original] : []
    if (!active) start(devices)
    const healthy = snapshot()
    sql('DELETE FROM used_certificate')
    const damaged = snapshot()
    assert.throws(() => start(devices), unavailable)
    assert.deepEqual(snapshot(), damaged)

    sql(`INSERT INTO used_certificate VALUES ('${original.fingerprint}')`)
    start(devices)
    assert.deepEqual(snapshot(), healthy)
    assert.throws(() => start([...devices, reuse]), invalidBinding)
    assert.deepEqual(snapshot(), healthy)
  })
}

test('startup rolls back a same-generation replacement after an earlier certificate insert lowers generation', t => {
  const { start, sql, snapshot } = fixture(t)
  const deviceB = { ...original, id: 'pc2', generation: 2, fingerprint: extraFingerprint }
  const replacementB = { ...deviceB, fingerprint: 'd'.repeat(64) }
  start([original, deviceB])
  const before = snapshot()
  sql(`
    CREATE TRIGGER lower_generation AFTER INSERT ON used_certificate
    WHEN NEW.fingerprint = '${replacement.fingerprint}'
    BEGIN
      UPDATE installation SET generation = 1 WHERE id = '${deviceB.id}';
    END
  `)

  assert.throws(() => start([replacement, replacementB]), unavailable)
  assert.deepEqual(snapshot(), before)
})

const faults = [
  ['an ignored certificate write', 'BEFORE', 'SELECT RAISE(IGNORE)'],
  ['loss of the previous certificate during rotation', 'AFTER',
    `DELETE FROM used_certificate WHERE fingerprint = '${original.fingerprint}'`],
  ['an extra history entry', 'AFTER', `INSERT INTO used_certificate VALUES ('${extraFingerprint}')`],
  ['same-start reuse after the previous history entry is deleted', 'AFTER',
    `DELETE FROM used_certificate WHERE fingerprint = '${original.fingerprint}'`, [reuse]],
]

for (const [fault, timing, statement, additionalDevices = []] of faults) {
  test(`startup rolls back ${fault} and can retry after trigger removal`, t => {
    const { start, sql, snapshot } = fixture(t)
    const before = snapshot()
    sql(`
      CREATE TRIGGER certificate_write_fault ${timing} INSERT ON used_certificate
      WHEN NEW.fingerprint = '${replacement.fingerprint}'
      BEGIN
        ${statement};
      END
    `)

    assert.throws(() => start([replacement, ...additionalDevices]), unavailable)
    assert.deepEqual(snapshot(), before)
    sql('DROP TRIGGER certificate_write_fault')

    start([replacement])
    const rotated = snapshot()
    assert.deepEqual(rotated.certificates, [original.fingerprint, replacement.fingerprint])
    assert.equal(rotated.installations.length, 1)
    assert.equal(rotated.installations[0].fingerprint, replacement.fingerprint)
    assert.equal(rotated.installations[0].generation, replacement.generation)
    assert.throws(() => start([replacement, reuse]), invalidBinding)
    assert.deepEqual(snapshot(), rotated)
  })
}
