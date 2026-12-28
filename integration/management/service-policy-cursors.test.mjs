import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { servicePolicyRoute } from './server/service-readers.mjs'

const start = Date.parse('2026-12-27T00:00:00Z')
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const legacy = {
  id: 'legacy', organizationId: 'org', siteId: 'lab',
  groupId: createHash('sha256').update(JSON.stringify(['lab', 'Synthetic'])).digest('hex'),
  permission: 'policy-evidence:read', expiresAt: '2026-12-27T01:00:00.000Z',
}
const reader = { ...legacy, id: 'reader', policyChangeFilter: true }
const peer = { ...reader, id: 'peer' }
const lower = { module: 'terminal', change: 'lower' }
const incomparable = { module: 'terminal', change: 'incomparable' }
const expired = { status: 400, code: 'cursor-expired' }
const denied = { status: 403, code: 'denied' }
const invalid = { status: 400, code: 'invalid-query' }
const empty = { total: 0, items: [], nextCursor: null }

function fixture(t, count) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-service-policy-cursors-'))
  const devices = Array.from({ length: count }, (_, index) => ({
    id: `pc-${String(index).padStart(2, '0')}`, site: 'lab', name: 'Synthetic', generation: 1,
    fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db, devices, members: [admin], serviceReaders: [reader, legacy, peer],
    organization: { id: 'org', label: 'Synthetic' }, sites: [{ id: 'lab', label: 'Lab' }],
  })
  sql = new DatabaseSync(db)
  registry.assign(admin, {
    targets: devices.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    changes: { group: 'Synthetic' },
  })
  const audit = sql.prepare('SELECT * FROM service_policy_audit ORDER BY rowid')
  return {
    registry, sql, devices,
    list: (query, principal = reader) => registry.servicePolicy(principal, new URLSearchParams(query)),
    audit: () => audit.all().map(row => ({ ...row })),
    report({ id, generation, fingerprint }, sequence, version) {
      assert.deepEqual(registry.report(fingerprint, {
        id, generation, sequence, os: 'linux', version: '2.0.0',
        policyObservation: { terminal: { version, local: 'allow', effective: 'allow' } },
      }), { accepted: true })
    },
  }
}

test('change pagination selects 20+1 ordered rows and binds device, module, condition and reader', t => {
  const f = fixture(t, 22)
  const [, ...matching] = f.devices
  for (const device of [...matching].reverse()) {
    f.report(device, 1, 3)
    f.report(device, 2, 2)
  }
  const expected = matching.map(({ id, generation }) => ({
    id, generation, terminal: {
      version: 2, local: 'allow', effective: 'allow', receivedAt: new Date(start).toISOString(), different: false,
    },
    clipboard: null,
    change: 'terminal:lower',
  }))
  const first = f.list(lower)
  const { nextCursor: cursor } = first
  assert.ok(cursor)
  assert.deepEqual(first, { total: 21, items: expected.slice(0, 20), nextCursor: cursor })
  assert.deepEqual(f.list({ cursor, change: lower.change, module: lower.module }), {
    total: 21, items: expected.slice(20), nextCursor: null,
  })
  assert.deepEqual(f.list({ ...lower, device: matching[0].id }), {
    total: 1, items: expected.slice(0, 1), nextCursor: null,
  })
  assert.deepEqual(f.list({ ...lower, device: f.devices[0].id }), empty)
  assert.deepEqual(f.list({ ...lower, change: 'changed' }), empty)
  for (const query of [
    { ...lower, device: matching.at(-1).id },
    { ...lower, module: 'clipboard.text-image' },
    { ...lower, change: 'changed' },
    { module: 'terminal', comparison: 'same' },
    {},
  ]) {
    assert.throws(() => f.list({ ...query, cursor }), expired)
  }
  assert.throws(() => f.list({ ...lower, cursor }, peer), expired)

  const tail = matching.at(-1)
  f.report(tail, 3, 1)
  const before = f.list(lower)
  f.report(tail, 4, 1)
  assert.throws(() => f.list({ ...lower, cursor: before.nextCursor }), expired)
  assert.deepEqual(f.list(lower), { total: 20, items: expected.slice(0, 20), nextCursor: null })
})

test('same-time replacement expires a cursor even when the filtered rows and evidence stay identical', t => {
  const f = fixture(t, 21)
  const tail = f.devices.at(-1)
  f.report(tail, 1, 1)
  f.report(tail, 2, 1)
  // Clipboard has no observations, so an identical terminal report leaves its result unchanged.
  const filters = { ...incomparable, module: 'clipboard.text-image' }
  const first = f.list(filters)
  assert.ok(first.nextCursor)
  const last = f.list({ ...filters, cursor: first.nextCursor })
  assert.deepEqual(last.items.map(row => row.id), [tail.id])
  f.report(tail, 3, 1)
  assert.throws(() => f.list({ ...filters, cursor: first.nextCursor }), expired)
  const fresh = f.list(filters)
  assert.equal(fresh.total, first.total)
  assert.deepEqual(fresh.items, first.items)
  assert.deepEqual(f.list({ ...filters, cursor: fresh.nextCursor }), last)
})

test('change continuations keep the original five-minute deadline', t => {
  const f = fixture(t, 41)
  const first = f.list(incomparable)
  assert.ok(first.nextCursor)
  t.mock.timers.tick(5 * 60_000 - 1)
  const second = f.list({ ...incomparable, cursor: first.nextCursor })
  assert.equal(second.total, 41)
  assert.deepEqual(second.items.map(row => row.id), f.devices.slice(20, 40).map(row => row.id))
  assert.ok(second.nextCursor)
  assert.deepEqual(f.list({ ...incomparable, cursor: second.nextCursor }).items.map(row => row.id), ['pc-40'])
  t.mock.timers.tick(1)
  for (const cursor of [first.nextCursor, second.nextCursor]) {
    assert.throws(() => f.list({ ...incomparable, cursor }), expired)
  }
})

test('change reads audit successful pages, permission denials and query or cursor errors', t => {
  const f = fixture(t, 21)
  const { nextCursor: cursor } = f.list(incomparable)
  assert.ok(cursor)
  assert.equal(f.list({ ...incomparable, cursor }).items.length, 1)
  assert.deepEqual(f.list(lower), empty)

  const malformed = 'change=&cursor=bad'
  assert.throws(() => f.list(malformed, legacy), denied)
  assert.throws(() => f.list(incomparable, { ...legacy, policyChangeFilter: true }), denied)
  const { policyChangeFilter, ...missingFlag } = reader
  assert.throws(() => f.list(incomparable, missingFlag), denied)
  assert.throws(() => f.list(incomparable, Object.assign(Object.create({ policyChangeFilter }), missingFlag)), denied)
  assert.throws(() => f.list(malformed), invalid)
  assert.throws(() => f.list({ ...incomparable, cursor: 'bad' }), expired)
  t.mock.timers.setTime(Date.parse(reader.expiresAt))
  assert.throws(() => f.list({ ...incomparable, cursor }), { status: 401, code: 'unauthenticated' })

  const rows = f.audit()
  assert.deepEqual(rows.map(row => [row.result, row.returned_count]), [
    ['ok', 20], ['ok', 1], ['ok', 0],
    ['denied', 0], ['denied', 0], ['denied', 0], ['denied', 0],
    ['invalid-query', 0], ['cursor-expired', 0], ['denied', 0],
  ])
  for (const row of [rows[0], rows[1], rows[2], rows[7], rows[8], rows[9]]) {
    assert.deepEqual([row.service_id, row.organization_id, row.site_id, row.group_id, row.action],
      [reader.id, reader.organizationId, reader.siteId, reader.groupId, reader.permission])
  }
  assert.equal(rows.at(-1).received_at, reader.expiresAt)
})

test('audit insert failure suppresses change page and error responses', async t => {
  const f = fixture(t, 21)
  const { nextCursor: cursor } = f.list(incomparable)
  assert.ok(cursor)
  const token = 'f'.repeat(64)
  const tokenSha256 = createHash('sha256').update(token).digest('hex')
  const route = servicePolicyRoute(f.registry, [{ ...reader, tokenSha256 }])
  const before = f.audit()
  f.sql.exec(`
    CREATE TRIGGER ignore_change_audit BEFORE INSERT ON service_policy_audit
    BEGIN SELECT RAISE(IGNORE); END
  `)
  for (const query of [{ ...incomparable, cursor }, { change: 'lower' }, { ...lower, cursor: 'bad' }]) {
    let status
    let body
    await route({ method: 'GET', headersDistinct: { authorization: [`Bearer ${token}`] } }, {
      setHeader() {},
      writeHead(value) { status = value },
      end(value) { body = JSON.parse(value) },
    }, new URLSearchParams(query))
    assert.deepEqual({ status, body }, { status: 503, body: { code: 'unavailable' } })
  }
  assert.deepEqual(f.audit(), before)
})
