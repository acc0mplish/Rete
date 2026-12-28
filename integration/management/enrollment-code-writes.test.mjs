import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'

import { createCodeWrites } from './registry/enrollment-code-writes.mjs'

const now = Date.parse('2026-01-02T03:04:05.678Z')
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE enrollment_code_audit (
      organization_id TEXT, site_id TEXT, id TEXT, actor_hash TEXT,
      result TEXT NOT NULL CHECK (result IN ('issued', 'consumed', 'failed')),
      recorded_at TEXT NOT NULL
    ) STRICT;
    CREATE TABLE probe (value TEXT NOT NULL) STRICT;
  `)
  return { db, ...createCodeWrites(db) }
}

test('record persists all six audit fields and preserves null and empty values', (t) => {
  const { db, record } = fixture(t)
  const select = db.prepare('SELECT * FROM enrollment_code_audit WHERE rowid = ?')
  const review = { organizationId: 'org', siteId: 'site', id: 'device' }
  const expected = {
    organization_id: 'org',
    site_id: 'site',
    id: 'device',
    actor_hash: 'synthetic-actor',
    result: 'issued',
    recorded_at: '2026-01-02T03:04:05.678Z',
  }

  const issued = record('issued', now, review, 'synthetic-actor')
  assert.equal(issued.changes, 1)
  assert.deepEqual({ ...select.get(issued.lastInsertRowid) }, expected)

  const consumed = record('consumed', now, { organizationId: '', id: '' }, '')
  assert.deepEqual({ ...select.get(consumed.lastInsertRowid) }, {
    ...expected, organization_id: '', site_id: null, id: '', actor_hash: '', result: 'consumed',
  })

  const failed = record('failed', now)
  assert.deepEqual({ ...select.get(failed.lastInsertRowid) }, {
    ...expected, organization_id: null, site_id: null, id: null, actor_hash: null, result: 'failed',
  })
})

test('record rejects an ignored insert', (t) => {
  const { db, record } = fixture(t)
  db.exec(`
    CREATE TRIGGER ignore_audit BEFORE INSERT ON enrollment_code_audit
    BEGIN SELECT RAISE(IGNORE); END;
  `)
  assert.throws(() => record('failed', now), unavailable)
})

test('record rejects a trigger write to another table', (t) => {
  const { db, record } = fixture(t)
  db.exec(`
    CREATE TRIGGER write_probe AFTER INSERT ON enrollment_code_audit
    BEGIN INSERT INTO probe VALUES ('side effect'); END;
  `)
  assert.throws(() => record('issued', now), unavailable)
})

test('record propagates SQL errors', (t) => {
  const { db, record } = fixture(t)
  db.exec(`
    CREATE TRIGGER abort_audit BEFORE INSERT ON enrollment_code_audit
    BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END;
  `)
  assert.throws(() => record('failed', now), { code: 'ERR_SQLITE_ERROR', message: 'synthetic audit failure' })
})

test('writeOne isolates each statement from earlier changes in the same transaction', (t) => {
  const { db, record, writeOne } = fixture(t)
  const insert = db.prepare('INSERT INTO probe VALUES (?)')
  const update = db.prepare('UPDATE probe SET value = ? WHERE value = ?')
  db.exec('BEGIN')
  try {
    insert.run('first')
    insert.run('second')
    assert.equal(writeOne(update, 'updated', 'first').changes, 1)
    assert.throws(() => writeOne(update, 'unused', 'missing'), unavailable)
    assert.throws(() => writeOne(db.prepare('UPDATE probe SET value = ?'), 'multiple'), unavailable)
    assert.equal(record('failed', now).changes, 1)
  } finally {
    db.exec('ROLLBACK')
  }
})
