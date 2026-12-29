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
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const sites = ['s1', 's2', 'removed'].map(id => ({ id, label: id }))
const planned = { id: 'Planned', name: 'Planned fixture', site: 's1' }
const [active, retired, outside, inconsistent] = ['Active', 'Retired', 'Outside', 'Inconsistent']
  .map((id, index) => ({
    id, name: id, site: id === 'Outside' ? 'removed' : 's1',
    generation: 1, fingerprint: String(index + 1).repeat(64),
  }))

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(asOf) })
  const dir = mkdtempSync(join(tmpdir(), 'rete-asset-batch-'))
  const path = join(dir, 'registry.sqlite')
  const db = new DatabaseSync(path)
  t.after(() => {
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    db,
    run(inspect, overrides = {}) {
      const registry = createRegistry({
        db: path, devices: [active], plannedAssets: [planned], sites, members: [admin, viewer],
        organization: { id: 'org', label: 'Fixture organization' },
        ...overrides,
      })
      try {
        inspect(registry)
      } finally {
        registry.close()
      }
    },
    audit: () => db.prepare('SELECT * FROM asset_lookup_audit ORDER BY rowid').all().map(row => ({ ...row })),
  }
}

const batch = (registry, ids, member = admin, ...options) =>
  registry.assetBatch(member, new URLSearchParams(ids.map(id => ['device', id])), ...options)

function report(registry, sequence) {
  const { id, generation, fingerprint } = active
  assert.deepEqual(registry.report(fingerprint, {
    id, generation, sequence, os: 'linux', version: '1.0.0',
  }), { accepted: true })
}

const single = (registry, id) => registry.assetLookup(admin, new URLSearchParams({ device: id }))

const auditRecord = returned_count => ({
  organization_id: 'org', actor_hash: actorHash(admin), recorded_at: asOf, returned_count,
})

function activeRecord(device, event) {
  return {
    kind: 'active', siteId: device.site, name: device.name, generation: device.generation,
    lastReportAt: null, suspended: false, collectionOutage: false, event, recordedAt: asOf,
  }
}

test('asset batch projects four states in request order and matches single lookup', t => {
  const f = fixture(t)
  f.run(() => {}, { devices: [active, retired, outside, inconsistent] })
  f.run(() => {}, { devices: [active, inconsistent] })
  f.run(registry => {
    f.db.prepare('UPDATE assignment SET site = ? WHERE id = ?').run('s2', inconsistent.id)
    const items = [
      { id: retired.id, record: { kind: 'retired', siteId: 's1', generation: 1, retiredAt: asOf } },
      { id: 'active', record: null },
      { id: planned.id, record: { kind: 'planned', siteId: 's1', name: planned.name } },
      { id: outside.id, record: null },
      { id: active.id, record: activeRecord(active, 'registered') },
      { id: inconsistent.id, record: null },
    ]
    const scopeRevision = registry.me(admin).scopeRevision
    assert.deepEqual(batch(registry, items.map(({ id }) => id)), { scopeRevision, asOf, items })
    const expectedAudit = items.map(({ record }) => auditRecord(Number(record !== null)))
    assert.deepEqual(f.audit(), expectedAudit)
    const withFirstReceipt = items.map(item => item.record?.kind === 'active'
      ? { ...item, record: { ...item.record, firstReceipt: null } } : item)
    assert.deepEqual(batch(registry, items.map(({ id }) => id), admin, true),
      { scopeRevision, asOf, items: withFirstReceipt })
    for (const { id, record } of items) {
      assert.deepEqual(single(registry, id), { scopeRevision, asOf, id, record })
    }
    assert.deepEqual(f.audit(), [...expectedAudit, ...expectedAudit, ...expectedAudit])
    assert.throws(() => registry.assetLookup(admin, new URLSearchParams('device=Active&device=Planned')),
      { status: 400, code: 'invalid-query' })
    assert.deepEqual(f.audit(), [...expectedAudit, ...expectedAudit, ...expectedAudit])
  }, { devices: [active, inconsistent], sites: sites.slice(0, 2) })
})

test('asset batch follows the current site and generation after movement and rebinding', t => {
  const f = fixture(t)
  const moved = { ...active, site: 's2', name: 'Moved fixture' }
  const replaced = { ...moved, generation: 2, fingerprint: 'f'.repeat(64) }
  for (const [device, event] of [[active, 'registered'], [moved, 'moved'], [replaced, 'replaced']]) {
    f.run(registry => {
      const items = [{ id: 'missing', record: null }, { id: device.id, record: activeRecord(device, event) }]
      assert.deepEqual(batch(registry, items.map(({ id }) => id)),
        { scopeRevision: registry.me(admin).scopeRevision, asOf, items })
    }, { devices: [device] })
  }
  assert.deepEqual(f.audit(), [0, 1, 0, 1, 0, 1].map(auditRecord))
})

test('asset batch enforces current administrator identity and strict batch bounds', t => {
  const f = fixture(t)
  f.run(registry => {
    assert.equal(registry.me(admin).assetBatchSupported, true)
    assert.equal(registry.me(admin).assetBatchFirstReceiptSupported, true)
    assert.equal(Object.hasOwn(registry.me(viewer), 'assetBatchSupported'), false)
    assert.equal(Object.hasOwn(registry.me(viewer), 'assetBatchFirstReceiptSupported'), false)
    assert.throws(() => batch(registry, [active.id], null), { status: 401, code: 'unauthenticated' })
    assert.throws(() => batch(registry, [active.id], { ...viewer, role: 'admin' }),
      { status: 403, code: 'forbidden' })
    assert.throws(() => batch(registry, [active.id], viewer, true), { status: 403, code: 'forbidden' })
    assert.throws(() => batch(registry, [active.id], null, true), { status: 401, code: 'unauthenticated' })
    for (const member of [{ ...admin, issuer: 'wrong' }, { ...admin, subject: 'wrong' }]) {
      assert.throws(() => batch(registry, [active.id], member), { status: 403, code: 'no-membership' })
    }

    const ids = Array.from({ length: 19 }, (_, index) => `fixture-${19 - index}`)
    ids.splice(9, 0, active.id)
    const invalid = { status: 400, code: 'invalid-query' }
    assert.throws(() => batch(registry, []), invalid)
    assert.throws(() => batch(registry, [...ids, 'overflow']), invalid)
    for (const query of [
      'device=', 'device=Active&device=', 'device=Active&device=Active', 'device=Active&generation=1',
      'device=Active&extra=', 'other=Active', 'device=Active%0A', 'device=x%2Fy',
      'device=%C3%A9', `device=${'x'.repeat(65)}`,
    ]) {
      assert.throws(() => registry.assetBatch(admin, new URLSearchParams(query)), invalid)
    }
    assert.deepEqual(f.audit(), [])

    const record = activeRecord(active, 'registered')
    assert.deepEqual(batch(registry, [active.id]), {
      scopeRevision: registry.me(admin).scopeRevision, asOf, items: [{ id: active.id, record }],
    })
    const items = ids.map(id => ({ id, record: id === active.id ? record : null }))
    assert.deepEqual(batch(registry, ids), { scopeRevision: registry.me(admin).scopeRevision, asOf, items })
    assert.deepEqual(f.audit(), [auditRecord(1), ...items.map(item => auditRecord(Number(item.record !== null)))])
  })
})

test('asset batch preserves the first receipt when a later sequence has an earlier timestamp', t => {
  const f = fixture(t)
  f.run(registry => {
    const firstAt = '2026-01-01T00:00:01.000Z'
    t.mock.timers.setTime(Date.parse(firstAt))
    report(registry, 3)
    t.mock.timers.setTime(Date.parse(asOf))
    report(registry, 4)

    const record = { ...activeRecord(active, 'registered'), lastReportAt: asOf }
    assert.deepEqual(batch(registry, [active.id], admin, true).items, [{
      id: active.id,
      record: { ...record, firstReceipt: { generation: 1, sequence: 3, receivedAt: firstAt } },
    }])
    assert.deepEqual(batch(registry, [active.id]).items, [{ id: active.id, record }])
    assert.deepEqual(single(registry, active.id).record, record)

    f.db.exec('DELETE FROM first_receipt')
    assert.deepEqual(batch(registry, [active.id], admin, true).items, [
      { id: active.id, record: { ...record, firstReceipt: null } },
    ])
  })
})

test('asset batch fails closed on corrupt first receipt with no committed batch audits', t => {
  const f = fixture(t)
  f.run(registry => {
    report(registry, 1)
    const ids = [planned.id, active.id]
    const before = f.audit()
    f.db.exec('UPDATE first_receipt SET sequence = 2')
    assert.throws(() => batch(registry, ids, admin, true), { status: 503, code: 'unavailable' })
    assert.deepEqual(f.audit(), before)
    assert.deepEqual(batch(registry, ids).items.map(({ record }) => record.kind), ['planned', 'active'])
    assert.deepEqual(f.audit(), [...before, auditRecord(1), auditRecord(1)])
  })
})

const unavailable = { status: 503, code: 'unavailable' }

for (const corruption of [
  'changed organization', 'missing organization',
  'missing active certificate history', 'missing retired certificate history',
]) {
  test(`asset batch rejects ${corruption} during runtime and recovers without partial audits`, t => {
    const f = fixture(t)
    const namedActive = { ...active, name: 'ActiveDisplayName' }
    f.run(() => {}, { devices: [namedActive, retired] })
    f.run(registry => {
      report(registry, 1)
      const items = [
        { id: planned.id, record: { kind: 'planned', siteId: planned.site, name: planned.name } },
        { id: namedActive.name, record: null },
        { id: active.id, record: { ...activeRecord(namedActive, 'registered'), lastReportAt: asOf } },
        { id: retired.id, record: { kind: 'retired', siteId: retired.site, generation: 1, retiredAt: asOf } },
      ]
      const ids = items.map(({ id }) => id)
      const scopeRevision = registry.me(admin).scopeRevision
      assert.deepEqual(batch(registry, ids), { scopeRevision, asOf, items })
      const before = f.audit()

      const organizationCorrupt = corruption.endsWith('organization')
      const fingerprint = corruption === 'missing retired certificate history' ? retired.fingerprint : active.fingerprint
      if (corruption === 'changed organization') {
        f.db.exec("UPDATE organization SET id = 'other-org' WHERE singleton = 1")
      } else if (corruption === 'missing organization') {
        f.db.exec('DELETE FROM organization WHERE singleton = 1')
      } else {
        assert.equal(f.db.prepare('DELETE FROM used_certificate WHERE fingerprint = ?').run(fingerprint).changes, 1)
      }

      for (const includeFirstReceipt of [false, true]) {
        assert.throws(() => batch(registry, ids, viewer, includeFirstReceipt), { status: 403, code: 'forbidden' })
        assert.throws(() => batch(registry, [active.id, active.id], admin, includeFirstReceipt),
          { status: 400, code: 'invalid-query' })
        assert.throws(() => batch(registry, ids, admin, includeFirstReceipt), unavailable)
        assert.deepEqual(f.audit(), before)
        if (organizationCorrupt) {
          for (const id of [planned.id, namedActive.name]) {
            assert.throws(() => batch(registry, [id], admin, includeFirstReceipt), unavailable)
            assert.deepEqual(f.audit(), before)
          }
        }
      }

      if (organizationCorrupt) {
        f.db.exec("INSERT INTO organization VALUES (1, 'org') ON CONFLICT(singleton) DO UPDATE SET id = excluded.id")
      } else {
        f.db.prepare('INSERT INTO used_certificate VALUES (?)').run(fingerprint)
      }

      assert.deepEqual(batch(registry, ids), { scopeRevision, asOf, items })
      const withFirstReceipt = items.map(item => item.record?.kind === 'active'
        ? { ...item, record: { ...item.record, firstReceipt: { generation: 1, sequence: 1, receivedAt: asOf } } }
        : item)
      assert.deepEqual(batch(registry, ids, admin, true), { scopeRevision, asOf, items: withFirstReceipt })
      const expectedAudit = [1, 0, 1, 1].map(auditRecord)
      assert.deepEqual(f.audit(), [...before, ...expectedAudit, ...expectedAudit])
    }, { devices: [namedActive] })
  })
}

for (const [name, timing, mutation] of [
  ['blocked insert', 'BEFORE', "SELECT RAISE(ABORT, 'fixture audit failure')"],
  ['ignored insert', 'BEFORE', 'SELECT RAISE(IGNORE)'],
  ['deleted insert', 'AFTER', 'DELETE FROM asset_lookup_audit WHERE rowid = NEW.rowid'],
  ['altered insert', 'AFTER', "UPDATE asset_lookup_audit SET actor_hash = 'wrong' WHERE rowid = NEW.rowid"],
  ['altered earlier insert', 'AFTER', 'UPDATE asset_lookup_audit SET returned_count = 0 WHERE rowid = NEW.rowid - 1'],
]) {
  test(`asset batch rolls back all candidate audits on ${name}`, t => {
    const f = fixture(t)
    f.run(registry => {
      single(registry, active.id)
      const before = f.audit()
      f.db.exec(`
        CREATE TRIGGER break_asset_audit ${timing} INSERT ON asset_lookup_audit
        WHEN NEW.returned_count = 0 BEGIN ${mutation}; END
      `)
      const ids = [active.id, 'missing']
      assert.throws(() => batch(registry, ids, admin, true), { status: 503 })
      assert.deepEqual(f.audit(), before)

      f.db.exec('DROP TRIGGER break_asset_audit')
      assert.deepEqual(batch(registry, ids).items, [
        { id: active.id, record: activeRecord(active, 'registered') },
        { id: 'missing', record: null },
      ])
      assert.deepEqual(f.audit(), [...before, auditRecord(1), auditRecord(0)])
    })
  })
}
