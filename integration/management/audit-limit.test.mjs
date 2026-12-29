import assert from 'node:assert/strict'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'
import { createOperatorAccess } from './registry/operator-access.mjs'

const admin = { id: 'admin', issuer: 'fixture', subject: 'operator', role: 'admin' }
const rival = { ...admin, id: 'rival', subject: 'rival' }
const login = '1'.repeat(32)
const newLogin = '2'.repeat(32)
const organization = 'fixture-org'
const now = 1_700_000_000_000
const input = { id: 'fixture-device', generation: 1, from: now, until: now + 1 }
const target = { organization, site: 'site-a', group: 'group-a', actorId: admin.id, login }
const denied = { status: 403, code: 'denied' }
const forbidden = { status: 403, code: 'forbidden' }
const grant = { ...target, revision: 'fixture-policy-v1', canQuery: true, canExport: true }

function fixture(t) {
  const db = new DatabaseSync(':memory:')
  const store = createDeviceAuditStore(db, { now: () => now })
  db.exec(`
    CREATE TABLE targets (id TEXT PRIMARY KEY, generation INTEGER, site TEXT, binding TEXT,
      group_label TEXT, group_id TEXT, edit_version INTEGER) STRICT;
    INSERT INTO targets VALUES ('fixture-device', 1, 'site-a',
      '00000000-0000-4000-8000-000000000001', 'Group A', 'group-a', 1);
  `)
  function append(first, previous) {
    db.exec('BEGIN IMMEDIATE')
    const tip = store.collect({ organization, id: input.id, generation: 1 }, {
      id: input.id, generation: 1, first, records: [makeAuditRecord(previous)],
    })
    db.exec('COMMIT')
    return tip
  }
  const tip = append(1)
  const findBound = db.prepare('SELECT * FROM targets WHERE id = ?')
  const members = new Map([[admin.id, admin], [rival.id, rival]])
  const allowed = new Set(['site-a', 'site-b'])
  const calls = []
  const options = {
    db, organizationId: organization, findBound,
    scope(member) {
      const configured = members.get(member.id)
      assert.equal(configured.issuer, member.issuer)
      assert.equal(configured.subject, member.subject)
      return { configured, admin: configured.role === 'admin', allowed, revision: 'membership-1' }
    },
    inScope: (saved, sites) => sites.has(saved.site),
    checkActiveBinding: saved => assert.equal(saved.generation, 1),
    assignments: {
      project(id) {
        const row = findBound.get(id)
        return { group: { id: row.group_id, label: row.group_label, siteId: row.site }, editVersion: row.edit_version }
      },
    },
  }
  let resolve = () => grant
  const access = createOperatorAccess({
    ...options, auditLimit(request) {
      calls.push(request)
      return resolve(request)
    },
  })
  const legacy = createOperatorAccess(options)
  t.after(() => { access.close(); legacy.close(); db.close() })
  return {
    db, access, legacy, options, members, allowed, calls,
    resolve(next) { resolve = next },
    preview: () => access.preview(admin, login, input),
    export: id => access.export(admin, login, id),
    append: () => append(2, tip.head),
    exports: () => db.prepare('SELECT * FROM audit_export_receipts ORDER BY rowid').all(),
    denials: () => db.prepare('SELECT * FROM audit_permission_denials ORDER BY rowid').all(),
  }
}

test('optional live limit narrows an otherwise authorized admin by exact site and group', t => {
  const f = fixture(t)
  const preview = f.preview()
  assert.equal(preview.rows.length, 1)
  assert.throws(() => preview.rows.pop(), TypeError)
  assert.deepEqual(f.export(preview.previewId), { version: 1, rows: preview.rows })
  assert.deepEqual(f.calls, [target, target])
  assert.equal(Object.isFrozen(f.calls[0]), true)
  for (const mismatch of [
    { site: 'site-b' }, { group: 'group-b' }, { organization: 'other-org' }, { actorId: rival.id }, { login: newLogin },
  ]) {
    f.resolve(() => ({ ...grant, ...mismatch }))
    assert.equal(f.legacy.preview(admin, login, input).rows.length, 1)
    assert.throws(f.preview, denied)
  }
})

test('owner, login, role and scope are rechecked before export', t => {
  const f = fixture(t)
  const { previewId } = f.preview()
  assert.throws(() => f.access.export(rival, login, previewId), forbidden)
  assert.throws(() => f.access.export(admin, newLogin, previewId), forbidden)
  f.members.set(admin.id, { ...admin, role: 'viewer' })
  assert.throws(f.preview, forbidden)
  assert.throws(() => f.export(previewId), forbidden)
  assert.equal(f.calls.length, 1)
  assert.deepEqual(f.exports(), [])
  f.members.set(admin.id, admin)
  f.allowed.delete('site-a')
  assert.throws(() => f.export(previewId), forbidden)
  assert.equal(f.calls.length, 1)
  f.allowed.add('site-a')
  const prior = f.preview()
  f.db.exec("UPDATE targets SET site = 'site-b', edit_version = 2")
  assert.throws(() => f.export(prior.previewId), forbidden)
  assert.throws(f.preview, denied)
  f.resolve(() => ({ ...grant, site: 'site-b' }))
  const previousLogin = f.preview()
  f.resolve(() => ({ ...grant, site: 'site-b', login: newLogin }))
  assert.throws(() => f.export(previousLogin.previewId), forbidden)
})

test('query-only and revoked permissions persist separate receipts', t => {
  const f = fixture(t)
  f.resolve(() => ({ ...grant, canExport: false }))
  const { previewId, rows } = f.preview()
  assert.equal(rows.length, 1)
  assert.throws(() => f.export(previewId), forbidden)
  f.resolve(() => ({ ...grant, canQuery: false }))
  assert.throws(f.preview, denied)
  const [receipt] = f.exports()
  const [exportDenial, queryDenial] = f.denials()
  assert.deepEqual([receipt.outcome, receipt.scope, receipt.row_count], ['denied', null, 0])
  assert.deepEqual([exportDenial.operation, queryDenial.operation], ['export', 'query'])
  assert.equal(exportDenial.correlation_id, receipt.correlation_id)
  assert.notEqual(queryDenial.correlation_id, receipt.correlation_id)
  for (const row of [exportDenial, queryDenial]) {
    assert.deepEqual([row.issuer, row.subject, row.role], [admin.issuer, admin.subject, admin.role])
    assert.equal(JSON.parse(row.scope).site, target.site)
    assert.equal(row.scope.includes(grant.revision), false)
    assert.equal(row.scope.includes('"rows"'), false)
  }
})

test('revision, source drift and invalid live authority release no payload', t => {
  const f = fixture(t)
  for (const resolve of [
    () => ({ ...grant, revision: 'fixture-policy-v2' }),
    () => null, () => undefined, () => { throw new Error('authority offline') },
    () => ({ ...grant, canExport: 'true' }), () => ({ ...grant, revision: 1 }),
    () => ({ ...grant, get canQuery() { return true } }),
    () => ({ ...grant, then() {} }), () => Promise.resolve(grant),
    () => Promise.reject(new Error('authority offline')),
  ]) {
    f.resolve(() => grant)
    const { previewId } = f.preview()
    f.resolve(resolve)
    assert.throws(() => f.export(previewId), forbidden)
  }
  f.resolve(() => grant)
  const { previewId } = f.preview()
  f.append()
  assert.throws(() => f.export(previewId), forbidden)
  assert.equal(f.exports().length, 11)
  for (const row of f.exports()) {
    assert.deepEqual([row.outcome, row.scope, row.row_count], ['denied', null, 0])
  }
  assert.deepEqual(f.denials(), [])
  for (const auditLimit of [undefined, null, grant, async () => grant]) {
    const access = createOperatorAccess({ ...f.options, auditLimit })
    assert.throws(() => access.preview(admin, login, input), denied)
    access.close()
  }
})
