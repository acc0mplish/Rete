import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const start = Date.parse('2026-01-01T00:00:00.123Z')
const interval = 180_000
const gap = interval + 1
const day = 86_400_000
const site = '서울 본사'
const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', label: 'Admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'viewer', role: 'viewer', sites: [site] }
const iso = offset => new Date(start + offset).toISOString()

function fixture(t, ids) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-recovery-impact-'))
  const db = join(directory, 'fleet.sqlite')
  const devices = ids.map((id, index) => ({
    id, site: id === 'outside' ? 'other' : site, name: id, generation: 1,
    fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const connections = []
  t.after(() => {
    for (const connection of connections.reverse()) connection.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(collectionOutages = []) {
    const registry = createRegistry({
      db, devices, members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
      sites: [site, 'other', 'empty'].map(id => ({ id, label: id })),
      collectionOutages,
    })
    connections.push(registry)
    return registry
  }
  const registry = open()
  const sql = new DatabaseSync(db)
  connections.push(sql)
  function query(params, member = admin, target = registry) {
    return target.groupRecoveries(member, new URLSearchParams({ site, ...params }))
  }
  return {
    registry, open, sql, query,
    at: offset => t.mock.timers.setTime(start + offset),
    impact: (params, target) => query({ collection: '1', impact: '1', ...params }, admin, target),
    report(id, sequence) {
      const { generation, fingerprint } = devices.find(device => device.id === id)
      assert.deepEqual(registry.report(fingerprint, { id, generation, sequence, os: 'linux', version: '1.0.0' }),
        { accepted: true })
    },
    assign(id, group) {
      const { editVersion } = registry.detail(admin, id).device
      registry.assign(admin, { targets: [{ id, editVersion }], changes: { group } })
      return registry.detail(admin, id).device.group.id
    },
    controlReport(id, action) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action, revision })
    },
    audits: () => sql.prepare('SELECT * FROM group_recovery_impact_audit ORDER BY rowid').all().map(row => ({ ...row })),
  }
}

function impact(total, states = {}) {
  return { total, normal: 0, delayed: 0, longUnreported: 0, never: 0, suspended: 0, pending: 0, ...states }
}

function audit(page, collectionBlocked = 0) {
  return {
    organization_id: 'org', actor_hash: actorHash(admin), site_id: page.siteId, group_id: page.groupId,
    recorded_at: page.asOf, returned_count: page.items.length, collection_blocked: collectionBlocked,
  }
}

test('19 of 20 recover after two consecutive reports while one stays delayed', t => {
  const ids = Array.from({ length: 20 }, (_, index) => `pc${String(index).padStart(2, '0')}`)
  const f = fixture(t, ids)
  const group = f.assign(ids[0], 'Fleet')
  for (const id of ids.slice(1)) f.assign(id, 'Fleet')
  for (const id of ids) f.report(id, 1)
  f.at(gap)
  assert.deepEqual(f.impact({ group }).impact, impact(20, { delayed: 20 }))

  const recovered = ids.slice(0, 19)
  for (const id of recovered) f.report(id, 2)
  const observing = f.impact({ group })
  assert.deepEqual(observing.impact, impact(20, { normal: 19, delayed: 1 }))
  assert.deepEqual(observing.counts, { observing: 19, confirmed: 0 })

  const confirmedAt = gap + interval
  f.at(confirmedAt)
  for (const id of recovered) f.report(id, 3)
  const confirmed = f.impact({ group, phase: 'confirmed' })
  assert.equal(confirmed.asOf, iso(confirmedAt))
  assert.deepEqual(confirmed.impact, impact(20, { normal: 19, delayed: 1 }))
  assert.deepEqual(confirmed.counts, { observing: 0, confirmed: 19 })
  assert.deepEqual(confirmed.items, recovered.map(id => ({
    id, generation: 1, lastReportAt: iso(confirmedAt),
    recovery: { phase: 'confirmed', previousAt: iso(0), firstAt: iso(gap), confirmedAt: iso(confirmedAt) },
  })))

  const filtered = f.impact({ group, phase: 'observing' })
  assert.deepEqual(filtered.impact, confirmed.impact)
  assert.deepEqual(filtered.counts, confirmed.counts)
  assert.deepEqual(filtered.items, [])
  assert.deepEqual(f.audits().slice(-2), [audit(confirmed), audit(filtered)])
})

test('impact covers all current report states and respects group and site scope', t => {
  const ids = ['normal', 'delayed', 'long', 'never', 'future', 'suspended']
  const f = fixture(t, [...ids, 'unassigned', 'outside'])
  const group = f.assign(ids[0], 'Fleet')
  for (const id of ids.slice(1)) f.assign(id, 'Fleet')
  const otherGroup = f.assign('outside', 'Fleet')
  const asOf = 900_001
  f.report('long', 1)
  f.at(asOf - 900_000)
  f.report('delayed', 1)
  f.at(asOf - interval)
  f.report('normal', 1)
  f.at(asOf + 1)
  f.report('future', 1)
  f.report('suspended', 1)
  f.controlReport('suspended', 'suspend')
  f.at(asOf)

  const states = { normal: 1, delayed: 1, longUnreported: 1, never: 1, suspended: 1, pending: 1 }
  assert.deepEqual(f.impact({ group }).impact, impact(6, states))
  assert.deepEqual(f.impact().impact, impact(7, { ...states, never: 2 }))
  assert.deepEqual(f.impact({ site: 'other', group: otherGroup }).impact, impact(1, { never: 1 }))
  assert.deepEqual(f.impact({ site: 'empty' }).impact, impact(0))
  f.assign('never', 'Destination')
  assert.deepEqual(f.impact({ group }).impact, impact(5, { ...states, never: 0 }))
})

test('suspended report impact matches the scoped client list before and after resuming', t => {
  const f = fixture(t, ['suspended', 'delayed', 'other-group', 'outside'])
  const group = f.assign('suspended', 'Fleet')
  f.assign('delayed', 'Fleet')
  f.assign('other-group', 'Support')
  f.assign('outside', 'Fleet')
  f.report('delayed', 1)
  f.at(gap)
  f.report('suspended', 1)
  for (const id of ['suspended', 'other-group', 'outside']) f.controlReport(id, 'suspend')

  const list = () => f.registry.list(admin, new URLSearchParams({ site, group, reportMode: 'suspended' }))
  const before = f.impact({ group }).impact
  const suspended = list()
  assert.deepEqual(before, impact(2, { suspended: 1, delayed: 1 }))
  assert.equal(suspended.total, before.suspended)
  assert.deepEqual(suspended.items.map(row => row.id), ['suspended'])

  f.at(gap + 1)
  f.controlReport('suspended', 'resume')
  const after = f.impact({ group }).impact
  const resumed = list()
  assert.deepEqual(after, impact(2, { normal: 1, delayed: 1 }))
  assert.equal(resumed.total, after.suspended)
  assert.deepEqual(resumed.items, [])
})

test('impact spans the evidence cap and 24-hour boundary', t => {
  const ids = Array.from({ length: 21 }, (_, index) => `pc${index}`)
  const f = fixture(t, ids)
  for (const id of ids) f.report(id, 1)
  f.at(gap)
  for (const id of ids) f.report(id, 2)
  const capped = f.impact()
  assert.equal(capped.items.length, 20)
  assert.deepEqual(capped.counts, { observing: 21, confirmed: 0 })
  assert.deepEqual(capped.impact, impact(21, { normal: 21 }))
  assert.deepEqual(f.audits(), [audit(capped)])

  let sequence = 2
  for (let offset = gap + interval; offset < gap + day; offset += interval) {
    f.at(offset)
    f.report(ids[0], ++sequence)
  }
  f.at(gap + day - 1)
  const inside = f.impact()
  assert.deepEqual(inside.counts, { observing: 0, confirmed: 1 })
  assert.deepEqual(inside.impact, impact(21, { normal: 1, longUnreported: 20 }))
  f.at(gap + day)
  const expired = f.impact()
  assert.deepEqual(expired.counts, { observing: 0, confirmed: 0 })
  assert.deepEqual(expired.items, [])
  assert.deepEqual(expired.impact, inside.impact)
})

test('impact is opt-in, strictly validated and audited only after authorized scoped reads', t => {
  const f = fixture(t, ['pc', 'outside'])
  const group = f.assign('pc', 'Fleet')
  const otherGroup = f.assign('outside', 'Fleet')
  const before = f.sql.prepare('PRAGMA data_version').get().data_version
  const legacy = f.query({ group })
  assert.deepEqual(legacy, {
    scopeRevision: f.registry.me(admin).scopeRevision, asOf: iso(0), from: iso(-day), siteId: site,
    groupId: group, phase: null, device: null, counts: { observing: 0, confirmed: 0 }, items: [],
  })
  const collection = f.query({ group, collection: '1' })
  assert.deepEqual(collection, { ...legacy, collectionOutage: null })
  assert.deepEqual(f.query({ group, device: 'pc', collection: '1' }), { ...collection, device: 'pc' })
  assert.equal(f.sql.prepare('PRAGMA data_version').get().data_version, before)

  const params = new URLSearchParams({ site, group, collection: '1', impact: '1' })
  for (const [member, status, code] of [
    [null, 401, 'unauthenticated'],
    [viewer, 403, 'forbidden'],
    [{ ...viewer, role: 'admin' }, 403, 'forbidden'],
    [{ ...admin, subject: 'unknown' }, 403, 'no-membership'],
  ]) {
    assert.throws(() => f.registry.groupRecoveries(member, params), { status, code })
  }
  for (const scope of [{ site: 'missing' }, { group: otherGroup }]) {
    assert.throws(() => f.impact(scope), { status: 404, code: 'not-found' })
  }
  for (const query of [
    'collection=1&impact=', 'collection=1&impact=0', 'collection=1&impact=true',
    'collection=1&impact=1+', 'collection=1&impact=1&impact=1', 'collection=1&impact=1&impact=0',
    'impact=1', 'collection=0&impact=1', 'collection=1&impact=1&device=pc',
    'collection=1&impact=1&device=',
  ]) {
    const invalid = new URLSearchParams(query)
    invalid.set('site', site)
    assert.throws(() => f.registry.groupRecoveries(admin, invalid), { status: 400, code: 'invalid-query' }, query)
  }
  assert.deepEqual(f.audits(), [])
  const page = f.impact({ group })
  assert.deepEqual(page, { ...collection, impact: impact(1, { never: 1 }) })
  assert.deepEqual(f.audits(), [audit(page)])
  const schema = f.sql.prepare("PRAGMA table_list('group_recovery_impact_audit')").get()
  assert.equal(schema.strict, 1)
  const columns = f.sql.prepare('PRAGMA table_info(group_recovery_impact_audit)').all()
  assert.deepEqual(columns.map(column => column.name).sort(), Object.keys(audit(page)).sort())
  assert.deepEqual(columns.filter(column => column.notnull === 0).map(column => column.name), ['group_id'])
})

test('site outage hides impact and evidence but records the blocked read', t => {
  const f = fixture(t, ['pc', 'outside'])
  f.report('pc', 1)
  f.at(gap)
  f.report('pc', 2)
  f.report('pc', 3)
  const outage = f.open([{ site, lastConfirmedAt: iso(gap) }])
  const page = f.impact({}, outage)
  assert.equal(page.groupId, null)
  assert.deepEqual(page.collectionOutage, { lastConfirmedAt: iso(gap) })
  assert.equal(page.impact, null)
  assert.deepEqual(page.counts, { observing: 0, confirmed: 0 })
  assert.deepEqual(page.items, [])
  const unaffected = f.impact({ site: 'other' }, outage)
  assert.equal(unaffected.collectionOutage, null)
  assert.deepEqual(unaffected.impact, impact(1, { never: 1 }))
  assert.deepEqual(f.audits(), [audit(page, 1), audit(unaffected)])
})

for (const [name, timing, mutation] of [
  ['ignored insert', 'BEFORE', 'SELECT RAISE(IGNORE)'],
  ['deleted insert', 'AFTER', 'DELETE FROM group_recovery_impact_audit WHERE rowid = NEW.rowid'],
  ['altered insert', 'AFTER', "UPDATE group_recovery_impact_audit SET actor_hash = 'wrong' WHERE rowid = NEW.rowid"],
  ['extra insert', 'AFTER', `
    INSERT INTO group_recovery_impact_audit
      (organization_id, actor_hash, site_id, group_id, recorded_at, returned_count, collection_blocked)
    VALUES (NEW.organization_id, NEW.actor_hash, NEW.site_id, NEW.group_id, NEW.recorded_at, 1, NEW.collection_blocked)
  `],
  ['altered prior audit', 'AFTER', 'UPDATE group_recovery_impact_audit SET returned_count = 1 WHERE rowid < NEW.rowid'],
  ['failed insert', 'BEFORE', "SELECT RAISE(ABORT, 'fixture audit failure')"],
]) {
  test(`impact read fails closed and rolls back on ${name}`, t => {
    const f = fixture(t, ['pc'])
    const initial = f.impact()
    const before = [audit(initial)]
    assert.deepEqual(f.audits(), before)
    f.at(1)
    f.sql.exec(`
      CREATE TRIGGER break_recovery_audit ${timing} INSERT ON group_recovery_impact_audit
      WHEN NEW.returned_count = 0 BEGIN ${mutation}; END
    `)
    assert.throws(() => f.impact(), { status: 503, code: 'unavailable' })
    assert.deepEqual(f.audits(), before)
    assert.equal(Object.hasOwn(f.query({ collection: '1' }), 'impact'), false)
    assert.deepEqual(f.audits(), before)

    f.sql.exec('DROP TRIGGER break_recovery_audit')
    const retried = f.impact()
    assert.equal(retried.asOf, iso(1))
    assert.deepEqual(retried.impact, impact(1, { never: 1 }))
    assert.deepEqual(f.audits(), [...before, audit(retried)])
  })
}
