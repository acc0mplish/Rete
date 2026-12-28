import assert from 'node:assert/strict'
import { createHash, randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { serviceWatchesRoute } from './server/service-readers.mjs'

const admin = { id: 'admin', issuer: 'synthetic', subject: 'admin', role: 'admin', sites: [] }
const devices = ['a', 'b'].map(fingerprint => ({
  id: `pc-${fingerprint}`, site: 's1', name: fingerprint, generation: 1, fingerprint: fingerprint.repeat(64),
}))
const [first, second] = devices.map(device => device.id)
const hash = value => createHash('sha256').update(value).digest('hex')
const token = 'f'.repeat(64)
const readers = ['A', 'B'].map(id => ({
  id, organizationId: 'org', siteId: 's1', groupId: hash(JSON.stringify(['s1', id])),
  permission: 'report-watches:read', expiresAt: '2099-01-01T00:00:00.000Z', tokenSha256: hash(token),
}))
const tables = ['assignment', 'assignment_tags', 'assignment_history', 'assignment_receipt', 'report_watch_scope']
const missing = { status: 404, code: 'not-found' }
const internal = error => error instanceof Error && error.status === undefined

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-assignment-atomicity-'))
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
    organization: { id: 'org', label: 'Fleet' }, serviceReaders: readers,
  })
  db = new DatabaseSync(path)
  const detail = id => registry.detail(admin, id).device
  const request = (changes, ids = [first]) => ({
    changes, targets: ids.map(id => ({ id, editVersion: detail(id).editVersion })),
  })
  const save = (body, operationId) => registry.assign(admin, body, operationId)
  const rows = table => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  return {
    registry, db, request, save,
    assign: (changes, ids) => save(request(changes, ids)),
    watch(id = first, operationId = randomUUID(), action = 'start') {
      registry.reportWatch(admin, id, { operationId, action, revision: detail(id).reportControl.revision })
      return operationId
    },
    visible: (group = 0) => registry.serviceWatches(readers[group], new URLSearchParams())
      .items.map(item => item.operationId),
    rows, snapshot: () => tables.map(rows),
  }
}

for (const [label, event, condition, legacy] of [
  ['assignment UPDATE', 'BEFORE UPDATE ON assignment', '', true],
  ['tags INSERT', 'BEFORE INSERT ON assignment_tags', ''],
  ['tags UPDATE', 'BEFORE UPDATE ON assignment_tags', ''],
  ['history INSERT', 'BEFORE INSERT ON assignment_history', ''],
  ['scope DELETE', 'BEFORE DELETE ON report_watch_scope', ''],
  ['second target', 'BEFORE INSERT ON assignment_history', `WHEN NEW.id = '${second}'`],
  ['COMMIT', 'AFTER INSERT ON assignment_history', ''],
]) {
  test(`assignment rolls back and retries after failed ${label}`, t => {
    const f = fixture(t)
    const ids = [first, second]
    f.assign({ group: 'A' }, ids)
    if (label === 'tags UPDATE') f.assign({ tags: ['Before'] }, ids)
    const watches = ids.map(id => f.watch(id))
    const operationId = legacy ? undefined : randomUUID()
    const body = f.request({ group: 'B', tags: ['After'] }, ids)
    const commit = label === 'COMMIT'
    f.db.exec(`
      CREATE TABLE parent (id INTEGER PRIMARY KEY);
      CREATE TABLE child (id INTEGER REFERENCES parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER reject_write ${event} ${condition}
      BEGIN ${commit ? 'INSERT INTO child VALUES (1)' : 'SELECT RAISE(IGNORE)'}; END;
    `)
    const before = f.snapshot()
    assert.throws(() => f.save(body, operationId), commit ? { code: 'ERR_SQLITE_ERROR', errcode: 787 } : internal)
    assert.deepEqual(f.snapshot(), before)
    assert.deepEqual(f.rows('child'), [])
    if (operationId) assert.throws(() => f.registry.receipt(admin, operationId), missing)
    assert.deepEqual(f.visible().sort(), watches.sort())
    assert.deepEqual(f.visible(1), [])
    f.db.exec('DROP TRIGGER reject_write')
    assert.deepEqual(f.save(body, operationId), { updated: 2 })
    assert.deepEqual(f.rows('report_watch_scope'), [])
    if (operationId) {
      const committed = f.snapshot()
      assert.deepEqual(f.save(body, operationId), { updated: 2 })
      assert.deepEqual(f.snapshot(), committed)
    }
  })
}

for (const [label, mutation, firstChanges] of [
  ['tags', `UPDATE assignment_tags SET tags = '["Corrupted"]'
    WHERE binding = (SELECT binding FROM assignment WHERE id = '${first}')`, true],
  ['version', `UPDATE assignment SET version = version - 1 WHERE id = '${first}'`, true],
  ['unchanged target', `UPDATE assignment SET owner = 'Corrupted' WHERE id = '${first}'`, false],
]) {
  test(`assignment rolls back when a later target corrupts earlier ${label}`, t => {
    const f = fixture(t)
    const ids = [first, second]
    const changes = { group: 'B', tags: ['After'] }
    f.assign({ group: 'A', tags: ['Before'] }, ids)
    if (!firstChanges) f.assign(changes)
    ids.forEach(id => f.watch(id))
    const body = f.request(changes, ids)
    const operationId = randomUUID()
    const before = f.snapshot()
    f.db.exec(`
      CREATE TRIGGER corrupt_earlier_target AFTER INSERT ON assignment_history
      WHEN NEW.id = '${second}'
      BEGIN ${mutation}; END;
    `)

    assert.throws(() => f.save(body, operationId), internal)
    assert.deepEqual(f.snapshot(), before)
    assert.throws(() => f.registry.receipt(admin, operationId), missing)

    f.db.exec('DROP TRIGGER corrupt_earlier_target')
    const result = { updated: firstChanges ? 2 : 1 }
    assert.deepEqual(f.save(body, operationId), result)
    const committed = f.snapshot()
    assert.deepEqual(f.save(body, operationId), result)
    assert.deepEqual(f.snapshot(), committed)
  })
}

test('watch scope survives no-op and alias edits, and never returns after a group round trip', t => {
  const f = fixture(t)
  const privateWatch = f.watch()
  f.assign({ group: 'A' })
  assert.deepEqual(f.visible(), [])
  f.watch(first, privateWatch, 'cancel')
  const watchA = f.watch()
  const before = f.snapshot()
  assert.deepEqual(f.assign({ group: 'A' }), { updated: 0 })
  assert.deepEqual(f.snapshot(), before)
  f.assign({ alias: 'Renamed' })
  assert.deepEqual(f.visible(), [watchA])
  f.assign({ group: 'B' })
  assert.deepEqual(f.visible(), [])
  assert.deepEqual(f.visible(1), [])
  f.watch(first, watchA)
  assert.deepEqual(f.visible(1), [])
  f.watch(first, watchA, 'cancel')
  const watchB = f.watch()
  assert.deepEqual(f.visible(1), [watchB])
  f.assign({ group: 'A' })
  f.watch(first, watchB)
  assert.deepEqual(f.visible(), [])
  assert.deepEqual(f.visible(1), [])
  assert.deepEqual(f.rows('report_watch_scope'), [])
})

test('assignment rejects a mismatched installation fingerprint with or without operationId', t => {
  const f = fixture(t)
  const body = f.request({ owner: 'Operator' }, [first, second])
  f.db.prepare('UPDATE installation SET fingerprint = ? WHERE id = ?').run('c'.repeat(64), second)
  const before = f.snapshot()
  assert.throws(() => f.save(body), missing)
  assert.throws(() => f.save(body, randomUUID()), missing)
  assert.deepEqual(f.snapshot(), before)
})

test('assignment rejects a current binding that is not a v4 UUID even with a fresh editVersion', t => {
  const f = fixture(t)
  f.db.prepare('UPDATE assignment SET binding = ? WHERE id = ?').run('bad-binding', first)
  const body = f.request({ group: 'A' })
  const before = f.snapshot()
  for (const op of [undefined, randomUUID()]) {
    assert.throws(() => f.save(body, op), { status: 409, code: 'stale-assignment' })
  }
  assert.deepEqual(f.snapshot(), before)
})

test('ignored service watch audit returns 503 and can be retried', async t => {
  const f = fixture(t)
  f.assign({ group: 'A' })
  const watch = f.watch()
  const route = serviceWatchesRoute(f.registry, [readers[0]])
  const req = { method: 'GET', headersDistinct: { authorization: [`Bearer ${token}`] } }
  const request = async () => {
    let result
    const res = {
      setHeader() {},
      writeHead(status) { result = { status } },
      end(body) { result.body = JSON.parse(body) },
    }
    await route(req, res, new URLSearchParams())
    return result
  }
  f.db.exec(`
    CREATE TRIGGER ignore_read BEFORE INSERT ON service_watch_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.deepEqual(await request(), { status: 503, body: { code: 'unavailable' } })
  assert.deepEqual(f.rows('service_watch_audit'), [])
  f.db.exec('DROP TRIGGER ignore_read')
  const result = await request()
  assert.equal(result.status, 200)
  assert.deepEqual(result.body.items.map(item => item.operationId), [watch])
  assert.equal(f.rows('service_watch_audit').length, 1)
})
