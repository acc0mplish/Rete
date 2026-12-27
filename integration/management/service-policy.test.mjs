import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { servicePolicyRoute } from './server/service-readers.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const group = 'Lab'
const principal = {
  id: 'reader', organizationId: 'org', siteId: 'site-a',
  groupId: createHash('sha256').update(JSON.stringify(['site-a', group])).digest('hex'),
  permission: 'policy-evidence:read', expiresAt: '2099-01-01T00:00:00.000Z',
}
const terminal = { version: 1, local: 'allow', effective: 'approval_required' }
const clipboard = { version: 2, local: 'deny', effective: 'deny' }
const cursorExpired = { status: 400, code: 'cursor-expired' }

function fixture(t, count = 21) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-service-policy-'))
  const ids = Array.from({ length: count }, (_, index) => `pc-${String(index).padStart(2, '0')}`)
  const devices = [...ids, 'ungrouped', 'other-site'].map((id, index) => ({
    id, name: 'Synthetic', generation: 1, site: id === 'other-site' ? 'site-b' : 'site-a',
    fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const other = { ...principal, id: 'other-reader' }
  const inventory = { ...principal, id: 'inventory-reader', permission: 'inventory:read' }
  const settings = {
    db: join(directory, 'registry.sqlite'),
    organization: { id: 'org', label: 'Synthetic' },
    sites: [{ id: 'site-a', label: 'A' }, { id: 'site-b', label: 'B' }],
    members: [admin], devices, serviceReaders: [principal, other, inventory],
  }
  let registry
  let db
  t.after(() => {
    db?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry(settings)
  const assign = (targets, label) => registry.assign(admin, {
    targets: targets.map(id => ({ id, editVersion: registry.detail(admin, id).device.editVersion })),
    changes: { group: label },
  })
  assign(ids, group)
  assign(['other-site'], group)
  db = new DatabaseSync(settings.db)
  return {
    db, ids, other, inventory, assign,
    reopen(options = {}) {
      registry.close()
      registry = null
      registry = createRegistry({ ...settings, ...options })
    },
    get registry() { return registry },
    list: (params, actor = principal) => registry.servicePolicy(actor, new URLSearchParams(params)),
    report(id, sequence, policyObservation) {
      const { fingerprint, generation } = devices.find(device => device.id === id)
      const body = { id, generation, sequence, os: 'linux', version: '2.0.0' }
      if (policyObservation !== undefined) body.policyObservation = policyObservation
      registry.report(fingerprint, body)
      return db.prepare('SELECT received_at FROM installation WHERE id = ?').get(id).received_at
    },
    control(id, action) {
      const { revision } = registry.detail(admin, id).device.reportControl
      registry.controlReport(admin, id, { action, revision })
    },
  }
}

test('policy returns exact evidence within its active site group', t => {
  const f = fixture(t)
  const id = 'pc-00'
  const receivedAt = f.report(id, 1, { terminal, 'clipboard.text-image': clipboard })
  t.mock.method(Date, 'now', () => Date.parse(receivedAt))
  const item = {
    id, generation: 1,
    terminal: { ...terminal, receivedAt, different: true },
    clipboard: { ...clipboard, receivedAt, different: false },
  }
  assert.deepEqual(f.list({ device: id }), { total: 1, items: [item], nextCursor: null })
  const first = f.list()
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(row => row.id), f.ids.slice(0, 20))
  assert.deepEqual(first.items[1], { id: 'pc-01', generation: 1, terminal: null, clipboard: null })
  assert.ok(first.nextCursor?.length <= 512)
  assert.deepEqual(f.list({ cursor: first.nextCursor }), {
    total: 21, items: [{ id: 'pc-20', generation: 1, terminal: null, clipboard: null }], nextCursor: null,
  })
  for (const device of ['PC-00', 'pc', 'other-site', 'ungrouped']) {
    assert.deepEqual(f.list({ device }), { total: 0, items: [], nextCursor: null })
  }
  f.assign([id], 'Moved')
  assert.deepEqual(f.list({ device: id }), { total: 0, items: [], nextCursor: null })
})

test('policy evidence requires a current nonfuture report and restores eligible evidence on resume', t => {
  const f = fixture(t, 1)
  const id = 'pc-00'
  const receivedAt = f.report(id, 1, { terminal })
  const received = Date.parse(receivedAt)
  let now = received - 1
  t.mock.method(Date, 'now', () => now)
  const missing = { id, generation: 1, terminal: null, clipboard: null }
  const eligible = { ...missing, terminal: { ...terminal, receivedAt, different: true } }
  const expectItem = row => assert.deepEqual(f.list(), { total: 1, items: [row], nextCursor: null })
  expectItem(missing)
  now = received
  expectItem(eligible)
  f.control(id, 'suspend')
  expectItem(missing)
  f.control(id, 'resume')
  expectItem(eligible)
  now = received + 180_000
  expectItem(eligible)
  now += 1
  expectItem(missing)

  now = Date.parse(f.report(id, 2, { 'clipboard.text-image': clipboard }))
  const current = { ...missing, clipboard: { ...clipboard, receivedAt: new Date(now).toISOString(), different: false } }
  expectItem(current)
  f.reopen({ collectionOutages: [{ site: 'site-a', lastConfirmedAt: null }] })
  expectItem(missing)
  f.reopen()
  now = Date.parse(f.report(id, 3))
  expectItem(missing)
})

test('policy filters projected evidence before paging and binds the entire scoped snapshot', t => {
  const f = fixture(t, 22)
  const id = 'pc-00'
  f.report('other-site', 1, { terminal })
  f.report('ungrouped', 1, { terminal })
  const receivedAt = f.report(id, 1, { terminal, 'clipboard.text-image': clipboard })
  t.mock.method(Date, 'now', () => Date.parse(receivedAt))
  const unknown = { module: 'terminal', comparison: 'unknown' }
  const different = { module: 'terminal', comparison: 'different' }
  const same = { module: 'clipboard.text-image', comparison: 'same' }
  const empty = { total: 0, items: [], nextCursor: null }
  const first = f.list(unknown)
  assert.equal(first.total, 21)
  assert.deepEqual(first.items.map(row => row.id), f.ids.slice(1, 21))
  assert.deepEqual(f.list({ cursor: first.nextCursor, comparison: 'unknown', module: 'terminal' }), {
    total: 21, items: [{ id: 'pc-21', generation: 1, terminal: null, clipboard: null }], nextCursor: null,
  })
  const expected = f.list({ device: id })
  assert.deepEqual(f.list({ ...different, device: id }), expected)
  assert.deepEqual(f.list(same), expected)
  assert.deepEqual(f.list({ ...different, comparison: 'same' }), empty)
  for (const device of ['other-site', 'ungrouped']) {
    assert.deepEqual(f.list({ ...different, device }), empty)
  }
  for (const filters of [{}, different, { ...unknown, module: same.module }, { ...unknown, device: 'pc-01' }]) {
    assert.throws(() => f.list({ ...filters, cursor: first.nextCursor }), cursorExpired)
  }
  f.report(id, 2, { terminal, 'clipboard.text-image': clipboard })
  assert.throws(() => f.list({ ...unknown, cursor: first.nextCursor }), cursorExpired)
})

test('current policy site outage hides evidence and invalidates cursors even when rows stay identical', t => {
  const f = fixture(t, 22)
  const receivedAt = f.report('pc-00', 1, { terminal })
  t.mock.method(Date, 'now', () => Date.parse(receivedAt))
  const setOutage = f.db.prepare('UPDATE site_review_outage SET active = ? WHERE site = ?')
  const unknown = { module: 'clipboard.text-image', comparison: 'unknown' }
  const filtered = { module: 'terminal', comparison: 'unknown' }
  const first = f.list(unknown)
  setOutage.run(1, 'site-b')
  assert.equal(f.list({ ...unknown, cursor: first.nextCursor }).total, 22)
  setOutage.run(1, 'site-a')
  assert.throws(() => f.list({ ...unknown, cursor: first.nextCursor }), cursorExpired)
  const duringOutage = f.list(filtered)
  assert.equal(duringOutage.total, 22)
  assert.deepEqual(duringOutage.items[0], { id: 'pc-00', generation: 1, terminal: null, clipboard: null })
  setOutage.run(0, 'site-a')
  assert.throws(() => f.list({ ...filtered, cursor: duringOutage.nextCursor }), cursorExpired)
  assert.equal(f.list(filtered).total, 21)

  const unchanged = fixture(t)
  const cursor = unchanged.list(filtered).nextCursor
  unchanged.db.exec("UPDATE site_review_outage SET active = 1 WHERE site = 'site-a'")
  assert.throws(() => unchanged.list({ ...filtered, cursor }), cursorExpired)
})

test('policy cursor binds later rows, report sequence, control revision, reader and registry instance', t => {
  const f = fixture(t)
  const id = 'pc-20'
  const receivedAt = f.report(id, 1)
  t.mock.method(Date, 'now', () => Date.parse(receivedAt))
  const cursor = () => f.list().nextCursor
  const initial = cursor()
  const [payload, signature] = initial.split('.')
  const tampered = `${payload}.${signature[0] === 'A' ? 'B' : 'A'}${signature.slice(1)}`
  for (const params of [
    { cursor: tampered }, { cursor: 'x'.repeat(513) }, { device: 'pc-00', cursor: initial },
  ]) {
    assert.throws(() => f.list(params), cursorExpired)
  }
  assert.throws(() => f.list({ cursor: initial }, f.other), cursorExpired)
  f.assign([id], 'Moved')
  assert.throws(() => f.list({ cursor: initial }), cursorExpired)
  f.assign([id], group)
  const beforeReport = cursor()
  f.report(id, 2)
  assert.throws(() => f.list({ cursor: beforeReport }), cursorExpired)
  const beforeControl = cursor()
  f.control(id, 'suspend')
  assert.throws(() => f.list({ cursor: beforeControl }), cursorExpired)
  f.control(id, 'resume')
  assert.throws(() => f.list({ cursor: beforeControl }), cursorExpired)
  const beforeRestart = cursor()
  f.reopen()
  assert.throws(() => f.list({ cursor: beforeRestart }), cursorExpired)
})

test('policy cursor expires five minutes after the first page even after a continuation', t => {
  const f = fixture(t, 41)
  let now = Date.now()
  t.mock.method(Date, 'now', () => now)
  const first = f.list()
  now += 5 * 60_000 - 1
  const second = f.list({ cursor: first.nextCursor })
  assert.deepEqual(second.items.map(row => row.id), f.ids.slice(20, 40))
  assert.deepEqual(f.list({ cursor: second.nextCursor }).items.map(row => row.id), ['pc-40'])
  now += 1
  assert.throws(() => f.list({ cursor: first.nextCursor }), cursorExpired)
  assert.throws(() => f.list({ cursor: second.nextCursor }), cursorExpired)
})

test('policy audits each outcome once, isolates other audits and keeps only permitted fields', t => {
  const f = fixture(t)
  const snapshot = () => f.db.prepare("SELECT name FROM sqlite_schema WHERE type = 'table' ORDER BY name")
    .all().filter(({ name }) => name.includes('audit') && name !== 'service_policy_audit')
    .map(({ name }) => [name, f.db.prepare(`SELECT * FROM "${name}" ORDER BY rowid`).all()])
  const before = snapshot()
  for (const table of ['service_inventory_audit', 'service_watch_audit', 'enrollment_audit_access']) {
    assert.ok(before.some(([name]) => name === table), table)
  }

  let now = Date.parse(principal.expiresAt) - 1
  t.mock.method(Date, 'now', () => now)
  const audit = f.db.prepare('SELECT * FROM service_policy_audit ORDER BY rowid')
  const expected = []
  function check(read, result, reader = principal, count = 0) {
    read()
    expected.push({
      received_at: new Date(now).toISOString(), service_id: reader?.id ?? null,
      organization_id: reader?.organizationId ?? null, site_id: reader?.siteId ?? null,
      group_id: reader?.groupId ?? null, action: 'policy-evidence:read', result, returned_count: count,
    })
    assert.deepEqual(audit.all().map(row => ({ ...row })), expected)
  }
  check(() => assert.equal(f.list({ device: 'pc-00' }).total, 1), 'ok', principal, 1)
  check(() => assert.equal(f.list({ device: 'ungrouped' }).total, 0), 'ok')
  for (const query of [
    'device=', 'cursor=', 'device=a&device=b', 'device=a.b', 'extra=synthetic-marker', 'versionState=below',
    'module=terminal', 'comparison=same', 'module=&comparison=same', 'module=terminal&comparison=',
    'module=clipboard&comparison=same', 'module=terminal&comparison=other',
    'module=terminal&module=terminal&comparison=same', 'module=terminal&comparison=same&comparison=same',
  ]) {
    check(() => assert.throws(() => f.list(query), { status: 400, code: 'invalid-query' }), 'invalid-query')
  }
  check(() => assert.throws(() => f.list({ cursor: 'bad' }), cursorExpired), 'cursor-expired')
  for (const actor of [f.inventory, admin, { ...principal, siteId: 'site-b' }]) {
    check(() => assert.throws(() => f.list({}, actor), { status: 403, code: 'denied' }), 'denied', null)
  }
  check(() => f.registry.servicePolicyDenied(null), 'denied', null)
  check(() => f.registry.servicePolicyDenied(principal), 'denied')
  now += 1
  check(() => assert.throws(() => f.list(), { status: 401, code: 'unauthenticated' }), 'denied')
  assert.deepEqual(snapshot(), before)
})

test('policy HTTP reads and denials fail closed when the real audit insert fails', async t => {
  const f = fixture(t)
  const token = 'f'.repeat(64)
  const reader = { ...principal, tokenSha256: createHash('sha256').update(token).digest('hex') }
  const route = servicePolicyRoute(f.registry, [reader])
  async function request(headersDistinct, params = { device: 'pc-00' }) {
    let status
    let body
    await route({ method: 'GET', headersDistinct }, {
      setHeader() {},
      writeHead(value) { status = value },
      end(value) { body = JSON.parse(value) },
    }, new URLSearchParams(params))
    return { status, body }
  }
  const headers = { authorization: [`Bearer ${token}`] }
  assert.deepEqual(await request(headers), {
    status: 200,
    body: { total: 1, items: [{ id: 'pc-00', generation: 1, terminal: null, clipboard: null }], nextCursor: null },
  })
  assert.deepEqual(await request({}), { status: 401, body: { code: 'unauthenticated' } })
  f.db.exec(`
    CREATE TRIGGER block_policy_audit BEFORE INSERT ON service_policy_audit
    BEGIN SELECT RAISE(ABORT, 'synthetic audit failure'); END
  `)
  const unavailable = { status: 503, body: { code: 'unavailable' } }
  assert.throws(() => f.list(), /synthetic audit failure/)
  assert.throws(() => f.registry.servicePolicyDenied(null), /synthetic audit failure/)
  assert.deepEqual(await request(headers), unavailable)
  assert.deepEqual(await request({}), unavailable)
  f.db.exec(`
    DROP TRIGGER block_policy_audit;
    CREATE TRIGGER ignore_policy_audit BEFORE INSERT ON service_policy_audit
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.deepEqual(await request(headers), unavailable)
  assert.deepEqual(await request({}), unavailable)
  assert.deepEqual(await request(headers, { module: 'terminal' }), unavailable)
  assert.deepEqual(await request(headers, { cursor: 'bad' }), unavailable)
  assert.throws(() => f.list({}, f.inventory), { status: 503, code: 'unavailable' })
  assert.equal(f.db.prepare('SELECT count(*) AS count FROM service_policy_audit').get().count, 2)
})
