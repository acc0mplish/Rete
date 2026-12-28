import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const issuer = 'https://localhost:9445'
const admin = { id: 'admin', role: 'admin', issuer, subject: 'a', sites: ['s1', 's2'] }
const viewer = { id: 'viewer', role: 'viewer', issuer, subject: 'v', sites: ['s1'] }
const device = (id, digit, site = 's1', generation = 1) => ({
  id, site, generation, fingerprint: digit.repeat(64), name: 'Office',
})
const a = device('pc1', '1')
const b = device('pc2', '2')
const hidden = device('pc3', '3', 's2')
const invalid = { status: 400, code: 'invalid-assignment' }
const stale = { status: 409, code: 'stale-assignment' }
const missing = { status: 404, code: 'not-found' }

function fixture(t, devices = [a, b, hidden]) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-tags-'))
  const db = join(directory, 'fleet.sqlite')
  const config = {
    db, devices,
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    members: [admin, viewer],
  }
  let registry
  function close() {
    registry?.close()
    registry = undefined
  }
  t.after(() => {
    close()
    rmSync(directory, { force: true, recursive: true })
  })
  return {
    db, close,
    open(current = devices) {
      close()
      registry = createRegistry({ ...config, devices: current })
      return registry
    },
  }
}

const detail = (registry, id = a.id, member = admin) => registry.detail(member, id).device
const page = (registry, params = {}, member = viewer) => registry.list(member, new URLSearchParams(params))
const target = (registry, id) => ({ id, editVersion: detail(registry, id).editVersion })
const assign = (registry, changes, ids = [a.id]) =>
  registry.assign(admin, { targets: ids.map(id => target(registry, id)), changes })
const state = (registry, id) => {
  const { tags, owner, editVersion, history } = detail(registry, id)
  return { tags, owner, editVersion, history: history.value }
}

test('tags normalize, preserve order and case, and change versions and field-only history', t => {
  const registry = fixture(t).open()
  const original = target(registry, a.id)
  const longest = '😀'.repeat(32)
  assert.deepEqual(detail(registry).tags, [])
  assert.deepEqual(assign(registry, { tags: [' e\u0301 ', 'É', longest] }), { updated: 1 })

  const saved = state(registry)
  assert.deepEqual(saved.tags, ['é', 'É', longest])
  assert.notEqual(saved.editVersion, original.editVersion)
  assert.deepEqual(saved.history.map(entry => entry.summary), ['admin · 태그 변경'])
  assert.match(saved.history[0].receivedAt, /^\d{4}-.*Z$/)
  assert.deepEqual(assign(registry, { tags: [' é ', ' E\u0301 ', longest] }), { updated: 0 })
  assert.deepEqual(state(registry), saved)
  assert.throws(() => registry.assign(admin, { targets: [original], changes: { tags: [] } }), stale)

  assert.deepEqual(assign(registry, { owner: 'Operator' }), { updated: 1 })
  const retained = state(registry)
  assert.deepEqual(retained.tags, saved.tags)
  assert.deepEqual(retained.history.map(entry => entry.summary), ['admin · 담당자 변경', 'admin · 태그 변경'])
  assert.deepEqual(assign(registry, { tags: ['É', 'é', longest] }), { updated: 1 })
  const reordered = state(registry)
  assert.deepEqual(reordered.tags, ['É', 'é', longest])
  assert.notEqual(reordered.editVersion, retained.editVersion)
  assert.deepEqual(reordered.history.slice(1), retained.history)
  assert.equal(reordered.history[0].summary, 'admin · 태그 변경')

  const ten = Array.from({ length: 10 }, (_, index) => `tag-${index}`)
  assert.deepEqual(assign(registry, { tags: ten }), { updated: 1 })
  assert.deepEqual(detail(registry).tags, ten)
  const beforeClear = state(registry)
  assert.deepEqual(assign(registry, { tags: [] }), { updated: 1 })
  const cleared = state(registry)
  assert.deepEqual(cleared.tags, [])
  assert.equal(cleared.owner, 'Operator')
  assert.notEqual(cleared.editVersion, beforeClear.editVersion)
  assert.equal(cleared.history[0].summary, 'admin · 태그 변경')
  assert.deepEqual(cleared.history.slice(1), beforeClear.history)
  assert.deepEqual(assign(registry, { tags: [] }), { updated: 0 })
  assert.deepEqual(state(registry), cleared)
})

test('invalid tags, unauthorized writers and stale or cross-site batches preserve assignments', t => {
  const registry = fixture(t).open()
  const ids = [a.id, b.id, hidden.id]
  const changes = { tags: ['replacement'], owner: 'New owner' }
  const batch = { targets: ids.slice(0, 2).map(id => target(registry, id)), changes }
  const snapshot = () => ids.map(id => state(registry, id))
  const initial = snapshot()
  assert.throws(() => registry.assign(null, batch), { status: 401 })
  assert.throws(() => registry.assign(viewer, batch), { status: 403 })
  assert.throws(() => registry.assign({ ...viewer, role: 'admin', sites: ['s1', 's2'] }, batch), { status: 403 })
  assert.throws(() => registry.assign({ ...admin, subject: 'other' }, batch), { status: 403 })
  assert.throws(() => assign(registry, changes, [a.id, hidden.id]), invalid)
  for (const tags of [
    null, 'string', {}, [null], [1], [''], ['   '], ['a,b'], ['\tvalid'],
    ['a\u0085b'], ['a\ud800'], ['\udc00a'], ['😀'.repeat(33)],
    ['é', ' e\u0301 '], Array.from({ length: 11 }, (_, index) => String(index)),
  ]) {
    assert.throws(() => registry.assign(admin, { ...batch, changes: { ...changes, tags } }), invalid)
  }
  assert.deepEqual(snapshot(), initial)

  assert.deepEqual(assign(registry, { tags: ['prior'] }, [b.id]), { updated: 1 })
  const beforeConflict = snapshot()
  assert.throws(() => registry.assign(admin, batch), stale)
  assert.deepEqual(snapshot(), beforeConflict)
  assert.deepEqual(assign(registry, changes, [a.id, b.id]), { updated: 2 })
  for (const id of [a.id, b.id]) {
    const current = state(registry, id)
    assert.deepEqual(current.tags, changes.tags)
    assert.equal(current.owner, changes.owner)
    assert.equal(current.history[0].summary, 'admin · 태그, 담당자 변경')
  }
})

test('tag search, detail, counts and cursors respect viewer scope', t => {
  const registry = fixture(t).open()
  assert.deepEqual(assign(registry, { tags: ['Réception'] }, [a.id, b.id]), { updated: 2 })
  assert.deepEqual(assign(registry, { tags: ['Réception', 'Private'] }, [hidden.id]), { updated: 1 })
  const query = { q: ' E\u0301CEP ', limit: '1' }
  const first = page(registry, query)
  assert.equal(first.total, 2)
  assert.equal(first.counts['never-reported'], 2)
  assert.equal(first.planned, 0)
  assert.deepEqual(first.items.map(row => row.id), [a.id])
  assert.deepEqual(first.items[0].tags, ['Réception'])
  assert.equal(first.items[0].editVersion, undefined)
  assert.ok(first.nextCursor)
  assert.equal(page(registry, query, admin).total, 3)
  assert.equal(page(registry, { q: 'private' }).total, 0)
  const outOfScope = page(registry, { ...query, site: 's2' })
  assert.equal(outOfScope.total, 0)
  assert.equal(outOfScope.counts['never-reported'], 0)
  assert.deepEqual(outOfScope.items, [])
  assert.throws(() => detail(registry, hidden.id, viewer), missing)
  const visible = detail(registry, a.id, viewer)
  assert.deepEqual(visible.tags, ['Réception'])
  assert.equal(visible.editVersion, undefined)
  assert.equal(visible.history.reason, 'forbidden')

  const continuation = { ...query, cursor: first.nextCursor }
  assert.deepEqual(page(registry, continuation).items.map(row => row.id), [b.id])
  assign(registry, { tags: ['Réception', 'Changed privately'] }, [hidden.id])
  assert.deepEqual(page(registry, continuation).items.map(row => row.id), [b.id])
  assert.deepEqual(assign(registry, { tags: ['Warehouse'] }), { updated: 1 })
  assert.throws(() => page(registry, continuation), { status: 400, code: 'cursor-expired' })
  const refreshed = page(registry, query)
  assert.equal(refreshed.total, 1)
  assert.equal(refreshed.counts['never-reported'], 1)
  assert.deepEqual(refreshed.items.map(row => row.id), [b.id])
  assert.equal(refreshed.nextCursor, null)
})

test('tag writes retain the 100-target limit and allow a full same-site batch', t => {
  const devices = Array.from({ length: 101 }, (_, index) => ({
    ...a, id: `pc-${index}`, fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const registry = fixture(t, devices).open()
  const ids = devices.map(({ id }) => id)
  const before = ids.map(id => state(registry, id))
  assert.throws(() => assign(registry, { tags: ['Shared'] }, ids), invalid)
  assert.deepEqual(ids.map(id => state(registry, id)), before)
  assert.deepEqual(assign(registry, { tags: ['Shared'] }, ids.slice(0, 100)), { updated: 100 })
  assert.equal(page(registry, { q: 'shared' }).total, 100)
  assert.deepEqual(state(registry, ids[100]), before[100])
})

// Pre-tag SQLite contract. SQL here models an older registry writing the same DB.
function legacyWrite(path, operation) {
  const db = new DatabaseSync(path)
  try {
    operation(db)
  } finally {
    db.close()
  }
}

test('pre-tag SQLite data migrates and old binding updates and deletes cannot revive tags', t => {
  const fleet = fixture(t, [a])
  legacyWrite(fleet.db, db => {
    db.exec(`
      CREATE TABLE assignment (
        id TEXT PRIMARY KEY, site TEXT NOT NULL, generation INTEGER NOT NULL,
        binding TEXT NOT NULL UNIQUE, version INTEGER NOT NULL DEFAULT 0,
        alias TEXT, "group" TEXT, owner TEXT
      ) STRICT;
      CREATE TABLE assignment_history (
        sequence INTEGER PRIMARY KEY, binding TEXT NOT NULL, id TEXT NOT NULL,
        generation INTEGER NOT NULL, actor TEXT NOT NULL, received_at TEXT NOT NULL,
        fields TEXT NOT NULL
      ) STRICT;
    `)
    const binding = randomUUID()
    db.prepare('INSERT INTO assignment VALUES (?, ?, ?, ?, 1, ?, ?, ?)')
      .run(a.id, a.site, a.generation, binding, 'Legacy desk', 'Legacy group', 'Legacy owner')
    db.prepare(`
      INSERT INTO assignment_history (binding, id, generation, actor, received_at, fields)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run(binding, a.id, a.generation, admin.id, '2026-01-01T00:00:00.000Z', '["alias"]')
  })

  assert.throws(() => fleet.open(), { status: 400, code: 'organization-mismatch' })
  legacyWrite(fleet.db, db => {
    db.exec(`
      CREATE TABLE organization (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL) STRICT;
      CREATE TABLE installation (
        id TEXT PRIMARY KEY, generation INTEGER NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL CHECK (active IN (0, 1)), sequence INTEGER NOT NULL DEFAULT 0,
        os TEXT, version TEXT, received_at TEXT
      ) STRICT;
      CREATE TABLE used_certificate (fingerprint TEXT PRIMARY KEY) STRICT;
      INSERT INTO organization VALUES (1, 'org');
    `)
    db.prepare('INSERT INTO used_certificate VALUES (?)').run(a.fingerprint)
    db.prepare('INSERT INTO installation (id, generation, fingerprint, active) VALUES (?, ?, ?, 1)')
      .run(a.id, a.generation, a.fingerprint)
  })

  let registry = fleet.open()
  const migrated = detail(registry)
  assert.deepEqual(migrated.tags, [])
  assert.equal(migrated.alias, 'Legacy desk')
  assert.equal(migrated.group.label, 'Legacy group')
  assert.equal(migrated.owner, 'Legacy owner')
  assert.deepEqual(migrated.history.value, [{
    receivedAt: '2026-01-01T00:00:00.000Z', summary: 'admin · 별칭 변경',
  }])
  assert.deepEqual(assign(registry, { tags: ['Legacy sentinel'] }), { updated: 1 })
  const saved = state(registry)
  registry = fleet.open()
  const persisted = state(registry)
  assert.deepEqual(persisted.tags, saved.tags)
  assert.deepEqual(persisted.history, saved.history)
  assert.notEqual(persisted.editVersion, saved.editVersion)
  assert.throws(() => registry.assign(admin, {
    targets: [{ id: a.id, editVersion: saved.editVersion }], changes: { tags: [] },
  }), stale)
  assert.deepEqual(state(registry), persisted)

  for (const change of [
    db => {
      const move = db.prepare(`
        UPDATE assignment SET site = ?, binding = ?, version = 0,
          alias = NULL, "group" = NULL, owner = NULL WHERE id = ?
      `)
      // Both moves happen on the older code before the new registry can reconcile.
      assert.equal(move.run('s2', randomUUID(), a.id).changes, 1)
      assert.equal(move.run(a.site, randomUUID(), a.id).changes, 1)
    },
    db => {
      assert.equal(db.prepare('DELETE FROM assignment WHERE id = ?').run(a.id).changes, 1)
      db.prepare('INSERT INTO assignment (id, site, generation, binding) VALUES (?, ?, ?, ?)')
        .run(a.id, a.site, a.generation, randomUUID())
    },
  ]) {
    assert.deepEqual(assign(registry, { tags: ['Binding sentinel'] }), { updated: 1 })
    assert.equal(page(registry, { q: 'binding sentinel' }).total, 1)
    fleet.close()
    legacyWrite(fleet.db, change)
    registry = fleet.open()
    assert.deepEqual(detail(registry).tags, [])
    assert.deepEqual(detail(registry).history.value, [])
    assert.deepEqual(page(registry).items[0].tags, [])
    assert.equal(page(registry, { q: 'sentinel' }).total, 0)
  }
})

test('moving, replacing and re-enrolling an installation start with empty tags', t => {
  const fleet = fixture(t, [a])
  let registry = fleet.open()
  function transition(next) {
    assert.deepEqual(assign(registry, { tags: ['Old binding'] }), { updated: 1 })
    const previous = target(registry, a.id)
    registry = fleet.open(next)
    assert.throws(() => registry.assign(admin, { targets: [previous], changes: { tags: ['Stale'] } }),
      next.length ? stale : missing)
    if (next.length) {
      assert.deepEqual(detail(registry).tags, [])
      assert.deepEqual(detail(registry).history.value, [])
      assert.deepEqual(page(registry, {}, admin).items[0].tags, [])
    }
    assert.equal(page(registry, { q: 'old binding' }, admin).total, 0)
  }
  transition([{ ...a, site: 's2' }])
  assert.throws(() => detail(registry, a.id, viewer), missing)
  transition([a])
  transition([device(a.id, '4', a.site, 2)])
  transition([])
  assert.throws(() => detail(registry), missing)
  registry = fleet.open([device(a.id, '5', a.site, 3)])
  assert.deepEqual(detail(registry).tags, [])
  assert.deepEqual(detail(registry).history.value, [])
  assert.deepEqual(page(registry).items[0].tags, [])
  assert.equal(page(registry, { q: 'old binding' }).total, 0)
})
