import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const id = 'pc1'
const fingerprint = 'a'.repeat(64)
const replacement = 'b'.repeat(64)
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewers = ['a', 'b'].map(site => ({
  id: site, role: 'viewer', label: site, issuer: 'issuer', subject: site, sites: [site],
}))
const device = { id, site: 'a', generation: 1, fingerprint, name: 'Office PC' }
const features = { profile: 'full', modules: { terminal: 'available' } }
const receivedAt = '2026-01-01T00:00:00.000Z'
const stale = { status: 409, code: 'invalid-sequence' }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-reports-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'fleet.sqlite')
  return {
    open(inspect, devices = [device]) {
      const registry = createRegistry({
        db, devices, organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        members: [admin, ...viewers],
      })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
    sql(inspect) {
      const connection = new DatabaseSync(db)
      try {
        return inspect(connection)
      } finally {
        connection.close()
      }
    },
  }
}

const detail = (registry, member = admin) => registry.detail(member, id).device
const report = (sequence, generation = 1) => ({
  id, generation, sequence, os: sequence % 2 ? 'linux' : 'windows', version: `1.0.${sequence}`,
})
const entry = ({ sequence, os, version }, receivedAt) => ({ sequence, receivedAt, os, version })

function accept(registry, body, certificate = fingerprint) {
  assert.deepEqual(registry.report(certificate, body), { accepted: true })
  const observed = detail(registry)
  assert.equal(observed.os, body.os)
  assert.equal(observed.version, body.version)
  assert.match(observed.lastReportAt, /^\d{4}-\d{2}-\d{2}T.*Z$/)
  return entry(body, observed.lastReportAt)
}

function snapshot(sql) {
  return sql(db => ({
    installation: db.prepare('SELECT * FROM installation WHERE id = ?').get(id),
    reports: db.prepare(
      'SELECT binding, sequence, received_at, os, version FROM report_history ORDER BY binding, sequence DESC',
    ).all(),
  }))
}

test('only accepted reports appear in scoped detail, newest 20 by sequence', t => {
  const { open, sql } = fixture(t)
  open(registry => {
    assert.deepEqual(detail(registry).recentReports, [])
    const expected = []
    for (let sequence = 1; sequence <= 21; sequence++) {
      expected.unshift(accept(registry, report(sequence)))
    }
    expected.pop()
    const before = snapshot(sql)
    assert.throws(() => registry.report(fingerprint, report(21)), stale)
    assert.throws(() => registry.report(fingerprint, report(20)), stale)
    assert.throws(() => registry.report(fingerprint, report(22, 2)), forbidden)
    assert.throws(() => registry.report(replacement, report(22)), forbidden)
    assert.deepEqual(snapshot(sql), before)
    assert.deepEqual(detail(registry).recentReports, expected)
    assert.deepEqual(detail(registry, viewers[0]).recentReports, expected)
    assert.deepEqual(detail(registry).history.value, [])
    assert.throws(() => detail(registry, viewers[1]), { status: 404, code: 'not-found' })
    const page = registry.list(admin, new URLSearchParams())
    assert.equal(page.items.length, 1)
    assert.equal(Object.hasOwn(page.items[0], 'recentReports'), false)
    const { binding } = sql(db => db.prepare('SELECT binding FROM assignment WHERE id = ?').get(id))
    assert.deepEqual(before.reports.map(row => ({ ...row })), expected.map(row => ({
      binding, sequence: row.sequence, received_at: row.receivedAt, os: row.os, version: row.version,
    })))
  })
})

for (const operation of ['INSERT', 'DELETE']) {
  test(`history ${operation} failure rolls back the whole report and permits retry`, t => {
    const { open, sql } = fixture(t)
    const next = report(21)
    const expected = open(registry => {
      const prior = []
      for (let sequence = 1; sequence <= 20; sequence++) {
        prior.unshift(accept(registry, report(sequence)))
      }
      assert.deepEqual(detail(registry).recentReports, prior)
      const before = snapshot(sql)
      sql(db => db.exec(`
        CREATE TRIGGER test_report_failure BEFORE ${operation} ON report_history
        BEGIN SELECT RAISE(ABORT, 'injected report history failure'); END;
      `))
      assert.throws(() => registry.report(fingerprint, next), /injected report history failure/)
      assert.deepEqual(snapshot(sql), before)
      assert.deepEqual(detail(registry).recentReports, prior)

      sql(db => db.exec('DROP TRIGGER test_report_failure'))
      const after = [accept(registry, next), ...prior.slice(0, 19)]
      assert.deepEqual(detail(registry).recentReports, after)
      return after
    })

    open(registry => {
      assert.throws(() => registry.report(fingerprint, next), stale)
      assert.deepEqual(detail(registry).recentReports, expected)
      assert.deepEqual(snapshot(sql).reports.map(row => row.sequence), expected.map(row => row.sequence))
    })
  })
}

function seedLegacy(sql, assignment, observed) {
  sql(db => {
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
    db.prepare('INSERT INTO used_certificate VALUES (?)').run(fingerprint)
    const { sequence, os, version } = report(12)
    db.prepare('INSERT INTO installation VALUES (?, 1, ?, 1, ?, ?, ?, ?)').run(
      id, fingerprint, sequence, observed ? os : null, observed ? version : null, observed ? receivedAt : null,
    )
    if (!assignment) return
    db.exec(`
      CREATE TABLE assignment (
        id TEXT PRIMARY KEY, site TEXT NOT NULL, generation INTEGER NOT NULL, binding TEXT NOT NULL UNIQUE,
        version INTEGER NOT NULL DEFAULT 0, alias TEXT, "group" TEXT, owner TEXT
      ) STRICT;
    `)
    db.prepare('INSERT INTO assignment (id, site, generation, binding) VALUES (?, ?, ?, ?)').run(
      id, assignment.site, assignment.generation, 'legacy-binding',
    )
  })
}

test('legacy migration seeds one attributable report and catches up after an old writer', t => {
  const { open, sql } = fixture(t)
  const original = entry(report(12), receivedAt)
  seedLegacy(sql, device, true)
  open(registry => {
    assert.deepEqual(detail(registry).recentReports, [original])
    assert.deepEqual(snapshot(sql).reports.map(row => row.binding), ['legacy-binding'])
  })

  const later = report(16)
  const laterAt = '2026-01-02T00:00:00.000Z'
  // Older registry code updates only the latest installation observation.
  sql(db => db.prepare(
    'UPDATE installation SET sequence = ?, os = ?, version = ?, received_at = ? WHERE id = ?',
  ).run(later.sequence, later.os, later.version, laterAt, id))

  for (let restart = 0; restart < 2; restart++) {
    open(registry => {
      assert.throws(() => registry.report(fingerprint, later), stale)
      assert.deepEqual(detail(registry).recentReports, [entry(later, laterAt), original])
      assert.deepEqual(snapshot(sql).reports.map(row => row.sequence), [16, 12])
    })
  }
})

for (const { name, assignment, observed } of [
  { name: 'no previous assignment', assignment: null, observed: true },
  { name: 'different previous site', assignment: { ...device, site: 'b' }, observed: true },
  { name: 'different previous generation', assignment: { ...device, generation: 2 }, observed: true },
  { name: 'sequence without observation', assignment: device, observed: false },
]) {
  test(`legacy migration skips history with ${name}`, t => {
    const { open, sql } = fixture(t)
    seedLegacy(sql, assignment, observed)
    open(registry => {
      assert.deepEqual(detail(registry).recentReports, [])
      assert.deepEqual(snapshot(sql).reports, [])
      assert.throws(() => registry.report(fingerprint, report(12)), stale)
    })
  })
}

test('site moves purge prior bindings even after returning to the original site', t => {
  const { open, sql } = fixture(t)
  open(registry => {
    accept(registry, { ...report(1), features })
    assert.deepEqual(detail(registry).featureHistory, [{ sequence: 1, modules: features.modules }])
  })
  for (const [site, sequence] of [['b', 2], ['a', 3]]) {
    open(registry => {
      assert.deepEqual(detail(registry).recentReports, [])
      assert.deepEqual(snapshot(sql).reports, [])
      assert.throws(() => registry.report(fingerprint, report(sequence - 1)), stale)
      assert.equal(Object.hasOwn(detail(registry), 'featureHistory'), false)
      const current = accept(registry, { ...report(sequence), features })
      assert.deepEqual(detail(registry).recentReports, [current])
      assert.deepEqual(detail(registry).featureHistory, [{ sequence, modules: features.modules }])
    }, [{ ...device, site }])
  }
})

test('retirement purges history and re-enrollment starts with a new history and sequence', t => {
  const { open, sql } = fixture(t)
  open(registry => {
    accept(registry, { ...report(5), features })
    assert.deepEqual(detail(registry).featureHistory, [{ sequence: 5, modules: features.modules }])
  })
  open(registry => {
    assert.throws(() => detail(registry), { status: 404, code: 'not-found' })
    assert.deepEqual(snapshot(sql).reports, [])
  }, [])
  open(registry => {
    assert.deepEqual(detail(registry).recentReports, [])
    assert.throws(() => registry.report(fingerprint, report(6)), forbidden)
    assert.equal(Object.hasOwn(detail(registry), 'featureHistory'), false)
    const current = accept(registry, { ...report(1, 2), features }, replacement)
    assert.deepEqual(detail(registry).recentReports, [current])
    assert.deepEqual(snapshot(sql).reports.map(row => row.sequence), [1])
    assert.deepEqual(detail(registry).featureHistory, [{ sequence: 1, modules: features.modules }])
  }, [{ ...device, generation: 2, fingerprint: replacement }])
})
