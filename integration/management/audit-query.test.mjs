import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuditOperator } from './audit-operator.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'

test('permission drift preserves trusted attribution privately and rolls back failed receipts', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  createDeviceAuditStore(db, { now: () => 10 })
  const actor = { id: 'admin', issuer: 'trusted', subject: 'operator', role: 'admin' }
  const scope = {
    organization: 'org', site: 'site', group: null, id: 'device', generation: 1,
    teamId: null, revision: 'session', permissionRevision: 'before',
  }
  let context = { ...scope, actor, binding: 'assignment', canQuery: true, canExport: true }
  const operator = createAuditOperator({ db, verifyContext: () => context, now: () => 10 })
  const spoof = { issuer: 'fake', subject: 'fake', eventId: 'client-event' }
  const input = { id: scope.id, generation: 1, from: 0, until: 11, actor: spoof, ...spoof }
  const preview = operator.query(spoof, input)
  context = { ...context, canQuery: false, permissionRevision: 'after' }
  assert.throws(() => operator.query(spoof, input), error => {
    assert.deepEqual({ ...error }, { status: 403, code: 'denied' })
    return error.message === 'denied'
  })
  const result = operator.export(spoof, preview)
  assert.deepEqual(result, { status: 'denied', correlationId: result.correlationId })
  const denials = () => db.prepare('SELECT * FROM audit_permission_denials ORDER BY rowid').all()
  const rows = denials()
  assert.deepEqual(rows.map(row => row.operation), ['query', 'export'])
  assert.equal(rows[1].correlation_id, result.correlationId)
  for (const row of rows) {
    assert.deepEqual([row.issuer, row.subject, row.role], [actor.issuer, actor.subject, actor.role])
    assert.deepEqual(JSON.parse(row.scope), { ...scope, permissionRevision: 'after' })
    assert.equal(JSON.stringify(row).includes(spoof.eventId), false)
  }
  db.exec(`CREATE TRIGGER block_denied BEFORE INSERT ON audit_export_receipts
    WHEN NEW.outcome = 'denied' BEGIN SELECT RAISE(IGNORE); END;`)
  assert.equal(operator.export(spoof, preview).status, 'unavailable')
  assert.deepEqual(denials(), rows)
  db.exec('DROP TRIGGER block_denied')
  context = { ...context, canQuery: 'false' }
  assert.throws(() => operator.query(spoof, input), { status: 403, code: 'denied' })
  assert.equal(operator.export(spoof, preview).status, 'denied')
  const last = db.prepare('SELECT * FROM audit_export_receipts ORDER BY rowid DESC LIMIT 1').get()
  assert.deepEqual([last.issuer, last.subject, last.role, last.scope], [null, null, null, null])
  assert.deepEqual(denials(), rows)
})

test('verified query bounds its window and rows, excludes other scopes, and rejects corrupt chains', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const now = 1_700_000_000_000
  const store = createDeviceAuditStore(db, { now: () => now })
  const scope = { organization: 'synthetic', id: 'device', generation: 1 }
  const context = {
    ...scope, actor: { id: 'admin', issuer: 'synthetic', subject: 'operator', role: 'admin' },
    site: 'site', group: null, teamId: null, binding: 'binding', revision: 'revision',
    permissionRevision: 'permission', canQuery: true, canExport: true,
  }
  const operator = createAuditOperator({ db, verifyContext: () => context, now: () => now })
  const query = { id: scope.id, generation: 1, from: now, until: now + 1 }
  const records = []
  function collect(key, first, batch) {
    db.exec('BEGIN IMMEDIATE')
    store.collect(key, { id: key.id, generation: key.generation, first, records: batch })
    db.exec('COMMIT')
  }
  for (let index = 0; index < 101; index++) records.push(makeAuditRecord(records.at(-1)?.hash))
  for (const key of [
    { ...scope, id: 'other-device' }, { ...scope, generation: 2 }, { ...scope, organization: 'other-org' },
  ]) collect(key, 1, [records[0]])
  for (let offset = 0; offset < 100; offset += 32) {
    collect(scope, offset + 1, records.slice(offset, Math.min(100, offset + 32)))
  }

  assert.deepEqual(operator.query(null, { ...query, from: now - 1, until: now }).rows, [])
  assert.throws(() => operator.query(null, { ...query, until: now + 31 * 86_400_000 }),
    { status: 400, code: 'invalid-query' })
  assert.throws(() => operator.query(null, { ...query, generation: 2 }), { status: 403, code: 'denied' })
  const { rows } = operator.query(null, query)
  assert.equal(rows.length, 100)
  assert.equal(rows.at(-1).sequence, 100)
  assert.deepEqual(Object.keys(rows[0]), ['source', 'sequence', 'receivedAt', 'timestamp', 'event', 'module', 'reason'])
  assert.throws(() => { rows[0].event = 9 }, TypeError)
  assert.throws(() => rows.pop(), TypeError)

  collect(scope, 101, records.slice(100))
  assert.throws(() => operator.query(null, query), { status: 400, code: 'query-limit' })
  db.prepare('DELETE FROM device_audit_records WHERE organization = ? AND id = ? AND generation = ? AND sequence = 1')
    .run(scope.organization, scope.id, scope.generation)
  assert.throws(() => operator.query(null, query), { status: 503, code: 'unavailable' })
})

test('expiry invalidates a preview even when its projected rows are unchanged', t => {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  const day = 86_400_000
  let time = 0
  const now = () => time
  const store = createDeviceAuditStore(db, { now })
  const scope = { organization: 'synthetic', id: 'device', generation: 1 }
  db.exec('BEGIN IMMEDIATE')
  const record = makeAuditRecord()
  const { next, head } = store.collect(scope, {
    id: scope.id, generation: scope.generation, first: 1, records: [record],
  })
  db.exec('COMMIT')
  time = day
  const operator = createAuditOperator({ db, now, verifyContext: () => ({
    ...scope, actor: { id: 'admin', issuer: 'synthetic', subject: 'operator', role: 'admin' },
    site: 'site', group: null, teamId: null, binding: 'binding', revision: 'revision',
    permissionRevision: 'permission', canQuery: true, canExport: true,
  }) })
  const query = { id: scope.id, generation: scope.generation, from: day, until: day + 1 }
  const preview = operator.query(null, query)
  assert.deepEqual(preview.rows, [])
  assert.equal(store.expire(scope, { days: 1, checkpoint: { next, head } }).expired, 1)
  assert.deepEqual(operator.query(null, query).rows, [])
  const result = operator.export(null, preview)
  assert.deepEqual(result, { status: 'denied', correlationId: result.correlationId })
})
