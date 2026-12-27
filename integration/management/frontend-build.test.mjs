import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import { test } from 'node:test'
import { createFeatureStore, reconcileFeatures } from './registry/feature-store.mjs'
import { validateReport } from './registry/validation.mjs'

const receivedAt = '2026-12-27T12:00:00.000Z'
const frontendBuild = { profile: 'agent', terminal: true, clipboard: false }
const features = { profile: 'full', modules: { terminal: 'available' } }

test('registry validates optional frontend build evidence and preserves existing report forms', () => {
  const required = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' }
  for (const optional of [{}, { features }, { frontendBuild },
    { frontendBuild: { profile: 'controller', terminal: false, clipboard: true } }]) {
    assert.doesNotThrow(() => validateReport({ ...required, ...optional }))
  }
  for (const optional of [
    { features, frontendBuild }, { frontendBuild: undefined }, { frontendBuild: null },
    { frontendBuild: { ...frontendBuild, receivedAt } },
    { frontendBuild: { ...frontendBuild, profile: 'unknown' } },
    { frontendBuild: { ...frontendBuild, terminal: 1 } },
    { frontendBuild: { ...frontendBuild, clipboard: true } },
    { frontendBuild: { profile: 'full', terminal: true, extra: false } },
  ]) {
    assert.throws(() => validateReport({ ...required, ...optional }), { status: 400, code: 'invalid-report' })
  }
})

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  t.after(() => db.close())
  db.exec(`
    CREATE TABLE assignment (id TEXT, site TEXT, generation INTEGER, binding TEXT) STRICT;
    CREATE TABLE installation (id TEXT, generation INTEGER, sequence INTEGER, active INTEGER, received_at TEXT) STRICT;
    CREATE TABLE report_features (binding TEXT PRIMARY KEY, sequence INTEGER NOT NULL, features TEXT NOT NULL) STRICT;
    INSERT INTO assignment VALUES ('pc1', 's1', 1, 'binding1');
  `)
  db.prepare("INSERT INTO installation VALUES ('pc1', 1, 1, 1, ?)").run(receivedAt)
  db.prepare("INSERT INTO report_features VALUES ('binding1', 1, ?)").run(JSON.stringify(features))
  reconcileFeatures(db)
  const store = createFeatureStore(db, new Map([['pc1', { site: 's1', generation: 1 }]]))
  return { db, store }
}

test('frontend build replaces feature evidence and stays out of feature availability', t => {
  const { db, store } = fixture(t)
  assert.equal(store.read('pc1', 's1', 1, 1).profile.value, 'full')
  assert.equal(store.readStatuses(['pc1'], 'terminal').get('pc1'), 'available')

  const advance = db.prepare('UPDATE installation SET sequence = ?')
  advance.run(2)
  store.write('binding1', 2, undefined, frontendBuild)
  reconcileFeatures(db)
  assert.deepEqual(store.read('pc1', 's1', 1, 2), { frontendBuild: { ...frontendBuild, receivedAt } })
  assert.equal(store.readStatuses(['pc1'], 'terminal').get('pc1'), null)
  for (const coordinates of [
    ['other', 's1', 1, 2], ['pc1', 's2', 1, 2], ['pc1', 's1', 2, 2], ['pc1', 's1', 1, 1],
  ]) {
    assert.equal(store.read(...coordinates), undefined)
  }
  assert.equal(db.prepare('SELECT count(*) AS count FROM report_features').get().count, 0)

  advance.run(3)
  store.write('binding1', 3, features)
  assert.equal(store.read('pc1', 's1', 1, 3).profile.value, 'full')
  assert.equal(db.prepare('SELECT count(*) AS count FROM report_frontend_build').get().count, 0)

  advance.run(4)
  store.write('binding1', 4, undefined, frontendBuild)
  advance.run(5)
  store.write('binding1', 5)
  assert.equal(store.read('pc1', 's1', 1, 5), undefined)
  assert.equal(db.prepare('SELECT count(*) AS count FROM report_frontend_build').get().count, 0)
})

test('reconciliation removes build evidence when its report or binding is no longer current', async t => {
  for (const [name, update] of [
    ['move', "UPDATE assignment SET site = 's2', binding = 'binding2'"],
    ['replacement', 'UPDATE installation SET generation = 2'],
    ['retirement', 'UPDATE installation SET active = 0'],
    ['sequence mismatch', 'UPDATE installation SET sequence = 2'],
    ['missing receipt time', 'UPDATE installation SET received_at = NULL'],
  ]) {
    await t.test(name, t => {
      const { db, store } = fixture(t)
      store.write('binding1', 1, undefined, frontendBuild)
      db.exec(update)
      assert.equal(store.read('pc1', 's1', 1, 1), undefined)
      reconcileFeatures(db)
      assert.equal(db.prepare('SELECT count(*) AS count FROM report_frontend_build').get().count, 0)
    })
  }
})
