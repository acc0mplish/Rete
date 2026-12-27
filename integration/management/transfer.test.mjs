import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const id = 'pc1'
const generation = 1
const fingerprint = 'a'.repeat(64)
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] }
const viewers = ['a', 'b'].map(site => ({
  ...admin, id: `viewer-${site}`, role: 'viewer', subject: site, sites: [site],
}))
const notFound = { status: 404, code: 'not-found' }
const staleSequence = { status: 409, code: 'invalid-sequence' }

function fixture(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-transfer-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const db = join(directory, 'fleet.sqlite')
  return {
    db,
    open(site, inspect) {
      const registry = createRegistry({
        db, organization: { id: 'org', label: 'Organization' }, members: [admin, ...viewers],
        sites: [{ id: 'a', label: 'Site A' }, { id: 'b', label: 'Site B' }],
        devices: [{ id, site, generation, fingerprint, name: 'Office PC' }],
      })
      try {
        return inspect(registry)
      } finally {
        registry.close()
      }
    },
  }
}

const list = (registry, member, params) => registry.list(member, new URLSearchParams(params))
const detail = (registry, member = admin) => registry.detail(member, id).device

function assertScope(registry, site) {
  for (const viewer of viewers) {
    if (viewer.sites.includes(site)) {
      assert.deepEqual(list(registry, viewer).items.map(row => [row.id, row.site.id]), [[id, site]])
      assert.deepEqual(detail(registry, viewer).history,
        { kind: 'missing', reason: 'forbidden', observedAt: null })
    } else {
      for (const params of [{}, { site }]) {
        const page = list(registry, viewer, params)
        assert.deepEqual(page.items, [])
        assert.equal(page.total, 0)
        assert.ok(Object.values(page.counts).every(count => count === 0))
      }
      assert.deepEqual(registry.me(viewer).scope.groups, [])
      assert.throws(() => detail(registry, viewer), notFound)
    }
  }
}

function assertEmpty(registry, site) {
  const fields = ({ site: location, os, version, lastReportAt, reportState, alias, group, owner }) =>
    [location.id, os, version, lastReportAt, reportState, alias, group, owner]
  const empty = [site, 'unknown', '미보고', null, 'never-reported', null, null, null]
  const device = detail(registry)
  assert.deepEqual(fields(device), empty)
  assert.deepEqual(device.history.value, [])
  assert.deepEqual(list(registry, admin).items.map(fields), [empty])
  const viewer = viewers.find(member => member.sites.includes(site))
  assert.deepEqual(list(registry, viewer).items.map(fields), [empty])
  assert.deepEqual(fields(detail(registry, viewer)), empty)
  assert.deepEqual(registry.me(admin).scope.groups, [])
  assertScope(registry, site)
}

const report = (sequence, os, version) => ({ id, generation, sequence, os, version })

function accept(registry, body) {
  assert.deepEqual(registry.report(fingerprint, body), { accepted: true })
  const device = detail(registry)
  assert.equal(device.os, body.os)
  assert.equal(device.version, body.version)
  assert.match(device.lastReportAt, /^\d{4}-.*Z$/)
  return device.lastReportAt
}

function populate(registry, site, body) {
  const receivedAt = accept(registry, body)
  const changes = { alias: `Alias ${site}`, group: `Group ${site}`, owner: `Owner ${site}` }
  assert.deepEqual(registry.assign(admin, {
    targets: [{ id, editVersion: detail(registry).editVersion }], changes,
  }), { updated: 1 })
  const device = detail(registry)
  assert.equal(device.alias, changes.alias)
  assert.equal(device.group.label, changes.group)
  assert.equal(device.owner, changes.owner)
  assert.equal(device.history.value.length, 1)
  assertScope(registry, site)
  return receivedAt
}

test('same enrollment moving A to B and back clears each site projection but keeps the sequence', t => {
  const { open } = fixture(t)
  const fromA = report(8, 'linux', '1.2.3')
  const fromB = report(9, 'windows', '2.3.4')
  const receivedAt = open('a', registry => populate(registry, 'a', fromA))
  open('a', registry => assert.equal(detail(registry).lastReportAt, receivedAt))

  open('b', registry => {
    assert.throws(() => registry.report(fingerprint, fromA), staleSequence)
    assertEmpty(registry, 'b')
    populate(registry, 'b', fromB)
  })

  open('a', registry => {
    for (const stale of [fromA, fromB]) {
      assert.throws(() => registry.report(fingerprint, stale), staleSequence)
    }
    assertEmpty(registry, 'a')
    accept(registry, report(10, 'macos', '3.4.5'))
    assertScope(registry, 'a')
  })
})

test('pre-assignment database discards unattributed observations while preserving the sequence', t => {
  const { db, open } = fixture(t)
  const legacy = new DatabaseSync(db)
  const prior = report(12, 'linux', '4.5.6')
  try {
    legacy.exec(`
      CREATE TABLE organization (singleton INTEGER PRIMARY KEY CHECK (singleton = 1), id TEXT NOT NULL) STRICT;
      CREATE TABLE installation (
        id TEXT PRIMARY KEY, generation INTEGER NOT NULL, fingerprint TEXT NOT NULL UNIQUE,
        active INTEGER NOT NULL CHECK (active IN (0, 1)), sequence INTEGER NOT NULL DEFAULT 0,
        os TEXT, version TEXT, received_at TEXT
      ) STRICT;
      CREATE TABLE used_certificate (fingerprint TEXT PRIMARY KEY) STRICT;
      INSERT INTO organization VALUES (1, 'org');
    `)
    legacy.prepare('INSERT INTO used_certificate VALUES (?)').run(fingerprint)
    legacy.prepare('INSERT INTO installation VALUES (?, ?, ?, 1, ?, ?, ?, ?)').run(
      id, generation, fingerprint, prior.sequence, prior.os, prior.version, '2026-01-01T00:00:00.000Z',
    )
  } finally {
    legacy.close()
  }

  open('b', registry => {
    assert.throws(() => registry.report(fingerprint, prior), staleSequence)
    assertEmpty(registry, 'b')
  })
  open('b', registry => {
    assert.throws(() => registry.report(fingerprint, prior), staleSequence)
    assertEmpty(registry, 'b')
    accept(registry, report(13, 'windows', '5.6.7'))
  })
})
