import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const asOf = '2026-01-01T00:00:00.000Z'
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'fixture', subject: 'a', sites: [] }
const sites = ['s1', 's2'].map(id => ({ id, label: id }))
const [affected, other] = sites.map(({ id }, index) => ({
  id: `Asset_${index + 1}`, name: 'Shared name', site: id,
  generation: 1, fingerprint: String(index + 1).repeat(64),
}))
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t, configured) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(asOf) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-asset-outage-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  const path = join(directory, 'registry.sqlite')
  const registry = createRegistry({
    db: path, sites, devices: [affected, other], members: [admin],
    organization: { id: 'org', label: 'Fixture organization' },
    collectionOutages: configured ? [{ site: affected.site, lastConfirmedAt: null }] : [],
  })
  t.after(() => registry.close())
  const db = new DatabaseSync(path)
  t.after(() => db.close())
  const scopeRevision = registry.me(admin).scopeRevision
  return {
    db,
    scopeRevision,
    single: device => registry.assetLookup(admin, new URLSearchParams({ device: device.id })),
    batch: (devices, includeFirstReceipt) => registry.assetBatch(
      admin, new URLSearchParams(devices.map(({ id }) => ['device', id])), includeFirstReceipt,
    ),
    audit: () => db.prepare('SELECT rowid, * FROM asset_lookup_audit ORDER BY rowid').all(),
    setActive: active => assert.equal(db.prepare('UPDATE site_review_outage SET active = ? WHERE site = ?')
      .run(active, affected.site).changes, 1),
  }
}

function item(device, collectionOutage, includeFirstReceipt = false) {
  return {
    id: device.id,
    record: {
      kind: 'active', siteId: device.site, name: device.name, generation: device.generation,
      lastReportAt: null, suspended: false, collectionOutage, event: 'registered', recordedAt: asOf,
      ...(includeFirstReceipt && { firstReceipt: null }),
    },
  }
}

function expectLookups(f, collectionOutage) {
  const envelope = { scopeRevision: f.scopeRevision, asOf }
  assert.deepEqual(f.single(affected), { ...envelope, ...item(affected, collectionOutage) })
  assert.deepEqual(f.single(other), { ...envelope, ...item(other, false) })
  for (const includeFirstReceipt of [false, true]) {
    assert.deepEqual(f.batch([other, affected], includeFirstReceipt), {
      ...envelope,
      items: [item(other, false, includeFirstReceipt), item(affected, collectionOutage, includeFirstReceipt)],
    })
  }
}

test('asset lookups observe live database outage activation and clearance at only the affected site', t => {
  const f = fixture(t, false)
  expectLookups(f, false)
  f.setActive(1)
  expectLookups(f, true)
  f.setActive(0)
  expectLookups(f, false)
  assert.deepEqual(f.audit().map(({ rowid, ...row }) => ({ ...row })), Array.from({ length: 18 }, () => ({
    organization_id: 'org', actor_hash: actorHash(admin), recorded_at: asOf, returned_count: 1,
  })))
})

test('configured outage stays visible when the live database flag is clear', t => {
  const f = fixture(t, true)
  expectLookups(f, true)
  f.setActive(0)
  expectLookups(f, true)
})

for (const configured of [false, true]) {
  for (const damage of ['missing', 'invalid']) {
    test(`asset lookups reject a ${damage} outage row with configured outage ${configured}`, t => {
      const f = fixture(t, configured)
      const row = f.db.prepare('SELECT * FROM site_review_outage WHERE site = ?').get(affected.site)
      f.single(other)
      if (damage === 'missing') {
        assert.equal(f.db.prepare('DELETE FROM site_review_outage WHERE site = ?').run(affected.site).changes, 1)
      } else {
        f.db.exec('PRAGMA ignore_check_constraints = ON')
        try {
          f.setActive(2)
        } finally {
          f.db.exec('PRAGMA ignore_check_constraints = OFF')
        }
      }

      const before = f.audit()
      assert.throws(() => f.single(affected), unavailable)
      assert.deepEqual(f.audit(), before)
      for (const includeFirstReceipt of [false, true]) {
        assert.throws(() => f.batch([other, affected], includeFirstReceipt), unavailable)
        assert.deepEqual(f.audit(), before)
      }
      assert.deepEqual(f.single(other), { scopeRevision: f.scopeRevision, asOf, ...item(other, false) })
      assert.deepEqual(f.batch([other], true), {
        scopeRevision: f.scopeRevision, asOf, items: [item(other, false, true)],
      })

      if (damage === 'missing') {
        f.db.prepare('INSERT INTO site_review_outage (site, active, last_confirmed_at, generation) VALUES (?, ?, ?, ?)')
          .run(row.site, row.active, row.last_confirmed_at, row.generation)
      } else {
        f.setActive(row.active)
      }
      expectLookups(f, configured)
    })
  }
}
