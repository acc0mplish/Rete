import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { servicePolicyRoute } from './server/service-readers.mjs'

const now = Date.parse('2026-12-27T00:00:00Z')
const at = offset => new Date(now + offset).toISOString()
const hash = value => createHash('sha256').update(value).digest('hex')
const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'admin', sites: [] }
const baseReader = {
  id: 'reader', organizationId: 'org', siteId: 'north', permission: 'policy-evidence:read',
  groupId: hash(JSON.stringify(['north', 'Lab'])), expiresAt: at(3_600_000),
}
const enabled = { ...baseReader, policyChangeFilter: true }
const terminal = 'terminal'
const clipboard = 'clipboard.text-image'
const evidence = (version, effective = 'allow', local = 'allow') => ({ version, local, effective })
const both = (version, effective) => ({ [terminal]: evidence(version, effective), [clipboard]: evidence(version, effective) })
const lower = { module: terminal, change: 'lower' }
const incomparable = { module: terminal, change: 'incomparable' }
const empty = { total: 0, items: [], nextCursor: null }
const denied = { status: 403, code: 'denied' }
const invalid = { status: 400, code: 'invalid-query' }
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t, groups = { pc1: 'Lab' }, configured = enabled) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-service-policy-changes-'))
  const token = 'e'.repeat(64)
  const reader = { ...configured, tokenSha256: hash(token) }
  const devices = Object.keys(groups).map((id, index) => ({
    id, name: 'Synthetic', generation: 1, site: id === 'south-pc' ? 'south' : 'north',
    fingerprint: (index + 1).toString(16).padStart(64, '0'),
  }))
  const settings = {
    db: join(directory, 'registry.sqlite'), devices, serviceReaders: [reader], members: [admin],
    organization: { id: 'org', label: 'Synthetic' },
    sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
  }
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen(collectionOutages = []) {
    registry?.close()
    registry = undefined
    registry = createRegistry({ ...settings, collectionOutages })
  }
  reopen()
  sql = new DatabaseSync(settings.db)
  const detail = id => registry.detail(admin, id).device
  function move(id, group) {
    registry.assign(admin, { targets: [{ id, editVersion: detail(id).editVersion }], changes: { group } })
  }
  for (const [id, group] of Object.entries(groups)) move(id, group)
  function report(id, sequence, policyObservation) {
    const { generation, fingerprint } = devices.find(device => device.id === id)
    assert.deepEqual(registry.report(fingerprint, {
      id, generation, sequence, os: 'linux', version: '2.0.0',
      ...(policyObservation === undefined ? {} : { policyObservation }),
    }), { accepted: true })
  }
  return {
    sql, move, reopen, report,
    pair(id, previous = both(2), current = both(1)) {
      report(id, 1, previous)
      report(id, 2, current)
    },
    control(id, action) {
      registry.controlReport(admin, id, { action, revision: detail(id).reportControl.revision })
    },
    list: (query = {}, principal = configured) => registry.servicePolicy(principal, new URLSearchParams(query)),
    audit: () => sql.prepare('SELECT result, returned_count FROM service_policy_audit ORDER BY rowid')
      .all().map(row => [row.result, row.returned_count]),
    async request(query) {
      let status
      let body
      const route = servicePolicyRoute(registry, [reader], Date.now)
      await route({ method: 'GET', headersDistinct: { authorization: [`Bearer ${token}`] } }, {
        setHeader() {},
        writeHead(value) { status = value },
        end(value) { body = JSON.parse(value) },
      }, new URLSearchParams(query))
      return { status, body }
    },
  }
}

function item(id, latest, receivedAt = at(0)) {
  const project = observation => observation
    ? { ...observation, receivedAt, different: observation.local !== observation.effective }
    : null
  return { id, generation: 1, terminal: project(latest?.[terminal]), clipboard: project(latest?.[clipboard]) }
}

function page(row) {
  return { total: 1, items: [row], nextCursor: null }
}

function changedItem(id, latest, query, receivedAt) {
  return { ...item(id, latest, receivedAt), change: `${query.module}:${query.change}` }
}

test('service classifies both modules independently and returns only current evidence', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t, { pc1: 'Lab', pc2: 'Lab', pc3: 'Lab', pc4: 'Lab', pc5: 'Lab' })
  const current = {
    pc1: { [terminal]: evidence(1), [clipboard]: evidence(2, 'deny') },
    pc2: { [terminal]: evidence(2, 'approval_required'), [clipboard]: evidence(1) },
    pc3: both(1),
  }
  f.pair('pc1', both(2), current.pc1)
  f.pair('pc2', both(2), current.pc2)
  f.report('pc3', 1)
  f.report('pc3', 2, current.pc3)
  f.pair('pc4', both(2), both(3, 'deny'))
  f.pair('pc5', both(2, 'deny'), { ...both(2, 'deny'), [terminal]: evidence(2, 'deny', 'deny') })

  for (const [module, change, id] of [
    [terminal, 'lower', 'pc1'], [terminal, 'changed', 'pc2'], [terminal, 'incomparable', 'pc3'],
    [clipboard, 'lower', 'pc2'], [clipboard, 'changed', 'pc1'], [clipboard, 'incomparable', 'pc3'],
  ]) {
    const query = { module, change }
    const expected = page(changedItem(id, current[id], query))
    assert.deepEqual(f.list(query), expected)
    assert.deepEqual(await f.request(query), { status: 200, body: expected })
  }
  const ordinary = page(item('pc1', current.pc1))
  assert.deepEqual(f.list({ device: 'pc1' }), ordinary)
  assert.deepEqual(f.list({ device: 'pc1', module: terminal, comparison: 'same' }), ordinary)
  assert.deepEqual(await f.request({ device: 'pc1', module: clipboard, comparison: 'different' }),
    { status: 200, body: ordinary })
  assert.deepEqual(f.list({ device: 'pc1', module: terminal, comparison: 'different' }), empty)
  assert.deepEqual(f.audit(), [...Array.from({ length: 15 }, () => ['ok', 1]), ['ok', 0]])
})

test('change requires opt-in on both configured reader and principal before query validation', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t)
  const legacy = fixture(t, { pc1: 'Lab' }, baseReader)
  const inherited = Object.assign(Object.create({ policyChangeFilter: true }), baseReader)
  for (const actor of [baseReader, inherited, { ...baseReader, policyChangeFilter: false }]) {
    assert.throws(() => f.list(lower, actor), denied)
    assert.throws(() => f.list('change=&comparison=same', actor), denied)
    assert.deepEqual(f.list({ device: 'pc1' }, actor), page(item('pc1')))
  }
  assert.throws(() => legacy.list(lower, enabled), denied)
  assert.equal((await legacy.request('change=&comparison=same')).status, 403)
  assert.deepEqual(await legacy.request({ module: terminal, comparison: 'unknown' }),
    { status: 200, body: page(item('pc1')) })
  const malformed = [
    'change=lower', 'module=terminal&change=', 'module=&change=lower',
    'module=clipboard&change=lower', 'module=terminal&change=LOWER', 'module=terminal&change=lower%20',
    'module=terminal&module=terminal&change=lower', 'module=terminal&change=lower&change=lower',
    'module=terminal&comparison=same&change=lower', 'module=terminal&comparison=&change=lower',
  ]
  for (const query of malformed) assert.throws(() => f.list(query), invalid, query)
  assert.deepEqual(f.audit(), [
    ...Array.from({ length: 3 }, () => [['denied', 0], ['denied', 0], ['ok', 1]]).flat(),
    ...malformed.map(() => ['invalid-query', 0]),
  ])
  assert.deepEqual(legacy.audit(), [['denied', 0], ['denied', 0], ['ok', 1]])
})

test('change intersects the device, group and site before reading comparison history', t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t, { pc1: 'Lab', pc2: 'Lab', pc3: 'Other', 'south-pc': 'Lab' })
  f.pair('pc1')
  f.pair('pc2', both(2), both(2, 'deny'))
  f.pair('pc3')
  f.pair('south-pc')
  const corrupt = f.sql.prepare(`
    UPDATE report_history SET policy_observation = '{broken'
    WHERE binding = (SELECT binding FROM assignment WHERE id = ?)
  `)
  corrupt.run('pc3')
  corrupt.run('south-pc')
  const expected = page(changedItem('pc1', both(1), lower))
  assert.deepEqual(f.list(lower), expected)
  assert.deepEqual(f.list({ ...lower, device: 'pc1' }), expected)
  for (const device of ['pc2', 'pc3', 'south-pc']) assert.deepEqual(f.list({ ...lower, device }), empty)
  corrupt.run('pc2')
  assert.deepEqual(f.list({ ...lower, device: 'pc1' }), expected)
  f.move('pc1', 'Other')
  assert.deepEqual(f.list({ ...lower, device: 'pc1' }), empty)
  f.move('pc1', 'Lab')
  assert.deepEqual(f.list({ ...lower, device: 'pc1' }), expected)
})

test('suspension, current outages and report time bound change eligibility', t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t)
  f.pair('pc1')
  const expectLower = () => {
    assert.deepEqual(f.list(lower), page(changedItem('pc1', both(1), lower)))
    assert.deepEqual(f.list(incomparable), empty)
  }
  const expectIncomparable = () => {
    assert.deepEqual(f.list(lower), empty)
    assert.deepEqual(f.list(incomparable), page(changedItem('pc1', null, incomparable)))
  }
  expectLower()
  f.control('pc1', 'suspend')
  expectIncomparable()
  f.control('pc1', 'resume')
  expectLower()
  const setOutage = f.sql.prepare("UPDATE site_review_outage SET active = ? WHERE site = 'north'")
  assert.equal(setOutage.run(1).changes, 1)
  expectIncomparable()
  setOutage.run(0)
  expectLower()
  f.reopen([{ site: 'north', lastConfirmedAt: null }])
  expectIncomparable()
  f.reopen()
  // Reconciliation can retain an outage record even after the setting is removed.
  setOutage.run(0)
  t.mock.timers.setTime(now - 1)
  expectIncomparable()
  t.mock.timers.setTime(now + 180_000)
  expectLower()
  t.mock.timers.tick(1)
  expectIncomparable()
})

test('latest two accepted reports decide gaps and missing observations', t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t)
  const expect = (query, latest) => assert.deepEqual(f.list(query), page(changedItem('pc1', latest, query)))
  expect(incomparable, null)
  f.report('pc1', 1, both(4))
  expect(incomparable, both(4))
  f.report('pc1', 3, both(3))
  expect(incomparable, both(3))
  f.report('pc1', 4)
  expect(incomparable, null)
  f.report('pc1', 5, both(2))
  expect(incomparable, both(2))
  f.report('pc1', 6, both(1))
  expect(lower, both(1))
  assert.deepEqual(f.list(incomparable), empty)
  f.sql.prepare('UPDATE report_history SET received_at = ? WHERE sequence = 5').run(at(1))
  expect(incomparable, both(1))
})

test('selected corrupt history or current evidence fails closed without a success audit', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t)
  f.pair('pc1', both(3), both(2))
  f.report('pc1', 3, both(1))
  const history = f.sql.prepare('UPDATE report_history SET policy_observation = ? WHERE sequence = ?')
  history.run('{broken', 1)
  assert.deepEqual(f.list(lower), page(changedItem('pc1', both(1), lower)))
  for (const [corrupt, sequence, restore] of [
    ['{broken', 2, both(2)], ['null', 3, both(1)], [JSON.stringify(both(2)), 3, both(1)],
  ]) {
    history.run(corrupt, sequence)
    assert.deepEqual(await f.request(lower), { status: 503, body: { code: 'unavailable' } })
    history.run(JSON.stringify(restore), sequence)
  }
  f.sql.exec("UPDATE report_policy_observation SET observation = '{broken'")
  assert.deepEqual(await f.request(lower), { status: 503, body: { code: 'unavailable' } })
  assert.deepEqual(f.audit(), [['ok', 1]])
})

test('success and error responses fail closed when policy audit writes abort or are ignored', async t => {
  t.mock.timers.enable({ apis: ['Date'], now })
  const f = fixture(t)
  f.pair('pc1')
  assert.deepEqual(await f.request(lower), { status: 200, body: page(changedItem('pc1', both(1), lower)) })
  for (const clause of ["ABORT, 'synthetic audit failure'", 'IGNORE']) {
    f.sql.exec(`
      CREATE TRIGGER block_policy_audit BEFORE INSERT ON service_policy_audit
      BEGIN SELECT RAISE(${clause}); END
    `)
    for (const query of [lower, 'change=']) {
      assert.deepEqual(await f.request(query), { status: 503, body: { code: 'unavailable' } })
    }
    assert.throws(() => f.list(lower, baseReader), clause === 'IGNORE' ? unavailable : /synthetic audit failure/)
    f.sql.exec('DROP TRIGGER block_policy_audit')
  }
  assert.deepEqual(f.audit(), [['ok', 1]])
})
