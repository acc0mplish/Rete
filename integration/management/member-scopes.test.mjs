import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'
import { rejectMemberAuditCommit } from './tests/member-audit-fk.mjs'

const time = '2026-01-01T00:00:00.000Z'
const site = ' 서울 + 연구 & 개발 '
const admin = { id: 'z-admin', label: '운영', issuer: 'fixture-issuer', subject: 'principal-a', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'A-viewer', subject: 'principal-v', role: 'viewer', sites: [site, 'a'] }
const unassigned = { ...viewer, id: 'b-viewer', subject: 'principal-u', sites: [] }
const otherAdmin = { ...admin, id: 'A-admin', subject: 'principal-b', sites: ['a'] }
const forbidden = { status: 403, code: 'forbidden' }
const expired = { status: 400, code: 'cursor-expired' }

function fixture(t, overrides = {}) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-member-scopes-'))
  const config = {
    db: join(dir, 'fleet.sqlite'),
    devices: [{ id: 'pc1', site: 'a', name: 'Fixture device', fingerprint: 'a'.repeat(64), generation: 1 }],
    members: [viewer, admin, unassigned, otherAdmin],
    organization: { id: 'org', label: 'Organization' },
    sites: ['a', site].map(id => ({ id, label: '동명 사업장' })),
    ...overrides,
  }
  let registry = createRegistry(config)
  const db = new DatabaseSync(config.db)
  t.after(() => {
    db.close()
    registry.close()
    rmSync(dir, { force: true, recursive: true })
  })
  return {
    registry, db,
    reopen(members) {
      registry.close()
      registry = createRegistry({ ...config, members })
      return registry
    },
  }
}

const read = (registry, query = {}, actor = admin) => registry.memberScopes(actor, new URLSearchParams(query))
const auditRows = db => db.prepare('SELECT * FROM member_scope_read_audit ORDER BY rowid').all()
  .map(row => ({ ...row }))

test('member scopes use effective configured scope and exact IDs, including an empty Unicode site', t => {
  const { registry } = fixture(t)
  const full = read(registry)
  assert.deepEqual(full, {
    scopeRevision: registry.me(admin).scopeRevision, role: null, siteId: null, member: null,
    counts: { admin: 2, viewer: 2 },
    items: [
      { id: otherAdmin.id, label: otherAdmin.label, role: 'admin', siteIds: null },
      { id: admin.id, label: admin.label, role: 'admin', siteIds: null },
      { id: viewer.id, label: viewer.label, role: 'viewer', siteIds: [site, 'a'] },
      { id: unassigned.id, label: unassigned.label, role: 'viewer', siteIds: [] },
    ],
    nextCursor: null,
  })
  assert.deepEqual(read(registry, { role: 'viewer', site }), {
    ...full, role: 'viewer', siteId: site, counts: { admin: 2, viewer: 1 }, items: [full.items[2]],
  })
  assert.deepEqual(read(registry, { role: 'admin', member: viewer.id, site }), {
    ...full, role: 'admin', siteId: site, member: viewer.id, counts: { admin: 0, viewer: 1 }, items: [],
  })
  assert.deepEqual(read(registry, { member: viewer.id.toLowerCase() }), {
    ...full, member: viewer.id.toLowerCase(), counts: { admin: 0, viewer: 0 }, items: [],
  })
  for (const missing of ['missing', site.trim()]) {
    assert.throws(() => read(registry, { site: missing }), { status: 404, code: 'not-found' })
  }
})

test('an organization with no sites distinguishes administrators and unassigned viewers', t => {
  const { registry } = fixture(t, { sites: [], devices: [], members: [unassigned, admin] })
  assert.deepEqual(read(registry).items.map(({ siteIds }) => siteIds), [null, []])
})

test('member scopes recheck identity and administrator role before query parsing', t => {
  const { registry, db } = fixture(t)
  for (const actor of [{ ...viewer, role: 'admin' }, unassigned]) {
    assert.throws(() => read(registry, { unknown: '' }, actor), forbidden)
  }
  for (const forged of [{ issuer: 'other' }, { subject: 'other' }, { id: otherAdmin.id }]) {
    assert.throws(() => read(registry, { unknown: '' }, { ...admin, ...forged }),
      { status: 403, code: 'no-membership' })
  }
  assert.throws(() => read(registry, {}, null), { status: 401, code: 'unauthenticated' })
  assert.deepEqual(auditRows(db), [])
})

test('member scope cursors paginate 41 results and retain the original five-minute expiry', t => {
  const start = Date.parse(time)
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const viewers = Array.from({ length: 39 }, (_, index) => ({
    ...viewer, id: `viewer-${String(index).padStart(2, '0')}`, subject: `principal-${index}`, sites: [],
  }))
  const { registry, db } = fixture(t, { members: [otherAdmin, ...viewers.toReversed(), admin] })
  const query = { role: 'viewer' }
  const first = read(registry, query)
  assert.deepEqual(first.items.map(item => item.id), viewers.slice(0, 20).map(item => item.id))
  assert.equal(first.counts.viewer, 39)
  const all = read(registry)
  assert.deepEqual(all.counts, { admin: 2, viewer: 39 })
  assert.deepEqual(all.items.slice(0, 2).map(item => item.id), [otherAdmin.id, admin.id])
  const cursor = all.nextCursor
  assert.ok(typeof cursor === 'string' && cursor.length <= 512)
  assert.throws(() => read(registry, { cursor }, otherAdmin), expired)
  assert.throws(() => read(registry, { cursor, ...query }), expired)
  assert.throws(() => read(registry, { cursor, site }), expired)
  assert.throws(() => read(registry, { cursor, member: admin.id }), expired)
  assert.throws(() => read(registry, { cursor: `${cursor}=` }), expired)
  assert.throws(() => read(registry, { cursor: `${cursor[0] === 'A' ? 'B' : 'A'}${cursor.slice(1)}` }), expired)
  const alphabet = 'ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789-_'
  const noncanonical = cursor.slice(0, -1) + alphabet[alphabet.indexOf(cursor.at(-1)) + 1]
  assert.deepEqual(Buffer.from(noncanonical.split('.')[1], 'base64url'), Buffer.from(cursor.split('.')[1], 'base64url'))
  assert.throws(() => read(registry, { cursor: noncanonical }), expired)

  for (let index = 0; index < 21; index++) {
    const device = registry.detail(admin, 'pc1').device
    registry.assign(admin, {
      targets: [{ id: 'pc1', editVersion: device.editVersion }],
      changes: { owner: `Operator ${index}` },
    }, randomUUID())
  }
  const receiptPage = registry.receipts(admin, new URLSearchParams())
  assert.ok(receiptPage.nextCursor)
  assert.throws(() => read(registry, { cursor: receiptPage.nextCursor }), expired)
  t.mock.timers.setTime(start - 1)
  assert.throws(() => read(registry, { cursor }), expired)
  t.mock.timers.setTime(start + 299_999)
  const second = read(registry, { cursor })
  assert.deepEqual(second.items.map(item => item.id), viewers.slice(18, 38).map(item => item.id))
  assert.ok(second.nextCursor)
  const last = read(registry, { cursor: second.nextCursor })
  assert.deepEqual(last.items.map(item => item.id), viewers.slice(38).map(item => item.id))
  assert.equal(last.nextCursor, null)
  t.mock.timers.setTime(start + 300_000)
  assert.throws(() => read(registry, { cursor: second.nextCursor }), expired)
  assert.deepEqual(auditRows(db).map(row => row.returned_count), [20, 20, 20, 1])
})

test('member scope audit is strict and atomic for empty reads, INSERT failures and failed COMMIT', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(time) })
  const { registry, db } = fixture(t)
  assert.deepEqual(db.prepare('PRAGMA table_info(member_scope_read_audit)').all()
    .map(row => [row.name, row.type, row.notnull]), [
    ['organization_id', 'TEXT', 1], ['actor_hash', 'TEXT', 1],
    ['recorded_at', 'TEXT', 1], ['returned_count', 'INTEGER', 1],
  ])
  assert.equal(db.prepare("SELECT strict FROM pragma_table_list WHERE name = 'member_scope_read_audit'").get().strict, 1)
  const missing = { member: 'missing' }
  const device = { site: 'a', device: 'pc1', generation: 1 }
  assert.deepEqual(read(registry, missing).items, [])
  const firstAudit = { organization_id: 'org', actor_hash: actorHash(admin), recorded_at: time, returned_count: 0 }
  assert.deepEqual(auditRows(db), [firstAudit])
  for (const [action, message] of [
    ["RAISE(ABORT, 'fixture failure')", /fixture failure/],
    ['RAISE(IGNORE)', /audit insertion failed/],
  ]) {
    const before = auditRows(db)
    db.exec(`CREATE TRIGGER audit_fault BEFORE INSERT ON member_scope_read_audit BEGIN SELECT ${action}; END`)
    assert.throws(() => read(registry), message)
    assert.throws(() => read(registry, device), message)
    assert.deepEqual(auditRows(db), before)
    db.exec('DROP TRIGGER audit_fault')
    assert.deepEqual(read(registry, missing).items, [])
    assert.deepEqual(auditRows(db), [...before, firstAudit])
  }
  const restoreAuditCommit = rejectMemberAuditCommit(db)
  assert.throws(() => read(registry), /FOREIGN KEY constraint failed/)
  assert.throws(() => read(registry, device), /FOREIGN KEY constraint failed/)
  assert.deepEqual(auditRows(db), [firstAudit, firstAudit, firstAudit])
  restoreAuditCommit()
  assert.equal(read(registry, {}, otherAdmin).items.length, 4)
  assert.deepEqual(auditRows(db), [firstAudit, firstAudit, firstAudit, {
    ...firstAudit, actor_hash: actorHash(otherAdmin), returned_count: 4,
  }])
})

test('member scope device selector requires an exact ID, site, and canonical safe generation', t => {
  const { registry, db } = fixture(t)
  for (const query of [
    'site=a&device=pc1', 'site=a&generation=1', 'device=pc1&generation=1',
    'site=a&device=pc1&device=pc1&generation=1', 'site=a&device=pc1&generation=1&generation=1',
    ...['', 'bad%2Fid', 'pc1%20', 'a'.repeat(65)].map(id => `site=a&device=${id}&generation=1`),
    ...['', '0', '-1', '01', '%2B1', '%201', '1%20', '1.0', '1e0', '0x1', '9007199254740992']
      .map(generation => `site=a&device=pc1&generation=${generation}`),
  ]) {
    assert.throws(() => read(registry, query), { status: 400, code: 'invalid-query' }, query)
  }
  assert.throws(() => read(registry, { site: 'a', device: 'pc1', generation: Number.MAX_SAFE_INTEGER }),
    { status: 404, code: 'not-found' })
  assert.deepEqual(auditRows(db), [])
})

test('member scopes roll back audit deletion, mutation and extra rows before a successful retry', t => {
  const { registry, db } = fixture(t)
  for (const query of [{}, { site: 'a', device: 'pc1', generation: 1 }]) {
    const expected = read(registry, query)
    for (const action of [
      'DELETE FROM member_scope_read_audit WHERE rowid = NEW.rowid',
      "UPDATE member_scope_read_audit SET actor_hash = 'changed' WHERE rowid = NEW.rowid",
      `INSERT INTO member_scope_read_audit (rowid, organization_id, actor_hash, recorded_at, returned_count)
       VALUES (-1, NEW.organization_id, NEW.actor_hash, NEW.recorded_at, NEW.returned_count)`,
    ]) {
      const before = auditRows(db)
      db.exec(`CREATE TRIGGER audit_fault AFTER INSERT ON member_scope_read_audit BEGIN ${action}; END`)
      assert.throws(() => read(registry, query), /audit insertion failed/)
      assert.deepEqual(auditRows(db), before)
      db.exec('DROP TRIGGER audit_fault')
      assert.deepEqual(read(registry, query), expected)
      assert.deepEqual(auditRows(db).slice(0, -1), before)
      assert.equal(auditRows(db).length, before.length + 1)
    }
  }
})

test('member scopes deny the old administrator identity after demotion or removal', t => {
  const { registry, db, reopen } = fixture(t)
  assert.ok(read(registry).items.length)
  const before = auditRows(db)
  const remaining = [viewer, unassigned, otherAdmin]
  for (const [members, error] of [
    [[...remaining, { ...admin, role: 'viewer' }], forbidden],
    [remaining, { status: 403, code: 'no-membership' }],
  ]) {
    const reopened = reopen(members)
    assert.throws(() => read(reopened), error)
    assert.throws(() => read(reopened, { site: 'a', device: 'pc1', generation: 1 }), error)
    assert.throws(() => read(reopened, { deviceCounts: '1' }), error)
    assert.deepEqual(auditRows(db), before)
  }
})
