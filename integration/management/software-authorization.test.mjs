import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createSoftwareInventory } from './registry/software-report.mjs'

function fixture(overrides = {}) {
  const deviceId = 'test-managed'
  const device = {
    deviceId, organizationId: 'test-org', groupId: 'test-group', bindingId: 'test-binding',
    generation: 1, management: 'managed', lifecycle: 'active', inventoryConsent: true,
    consentRevision: 1, reportingEnabled: true, policy: 'allow', moduleDecision: 'Allow',
    allowedProducts: new Set(['test-editor']), ...overrides,
  }
  const accepted = {
    deviceId, generation: 1, observedAt: 10, software: [{ productId: 'test-editor', version: '1' }],
    os: 'linux', arch: 'x64', memoryBand: '8-to-16-gib',
  }
  const access = {
    actorId: 'test-admin', role: 'admin', permissions: { softwareRead: true },
    organizationId: 'test-org', groups: new Set(['test-group']), scopeRevision: 1,
  }
  const reporter = {
    deviceId, organizationId: 'test-org', bindingId: 'test-binding', generation: 1, consentRevision: 1,
    permissions: { softwareReport: true },
  }
  const events = []
  let mode = 'save'
  const inventory = createSoftwareInventory({
    readDevice: id => id === deviceId ? device : null,
    listDeviceIds: () => [deviceId],
    resolveAdmin: session => session === 'test-admin-session' ? access : null,
    resolveReporter: session => session === 'test-reporter-session' ? reporter : null,
    audit: event => {
      if (mode === 'throw') throw new Error('test-audit-failure')
      if (mode === 'unconfirmed') return undefined
      events.push(event)
      return true
    },
  })
  return {
    device, reporter, access, events, inventory, setMode: value => { mode = value },
    list: query => inventory.listSoftwareInventory('test-admin-session', query),
    detail: () => inventory.readSoftwareInventory('test-admin-session', deviceId),
    lookup: () => inventory.lookupSoftwareSnapshot('test-admin-session', deviceId),
    report: (sequence = 1, snapshot = accepted) => inventory.report('test-reporter-session', { sequence, snapshot }),
  }
}

test('reporting defaults off and requires distinct consent, policy, module and allowlist', () => {
  for (const overrides of [
    { reportingEnabled: undefined }, { reportingEnabled: false }, { inventoryConsent: undefined },
    { inventoryConsent: false }, { policy: undefined }, { policy: 'deny' }, { moduleDecision: undefined },
    { moduleDecision: 'Deny' }, { moduleDecision: 'Pending' }, { allowedProducts: undefined },
    { allowedProducts: new Set(['live-editor']) },
  ]) {
    const f = fixture(overrides)
    assert.equal(f.report().status, 'rejected')
    assert.equal(f.lookup(), null)
  }
})

test('reporting requires managed active enrollment and trusted matching reporter permission', () => {
  for (const overrides of [
    { management: 'personal' }, { lifecycle: undefined }, { lifecycle: 'retired' }, { bindingId: undefined },
  ]) assert.throws(() => fixture(overrides).report(), { status: 403 })
  const f = fixture()
  assert.throws(() => f.inventory.report(f.reporter, {}), { status: 403 })
  f.reporter.permissions = {}
  assert.throws(() => f.report(), { status: 403 })
})

test('current permission, organization and group scope apply to list, detail and the shared projection', () => {
  const f = fixture()
  f.report()
  assert.equal(f.list().items.length, 1)
  assert.equal(f.detail().row.status, 'reported')
  assert.equal(f.lookup().deviceId, 'test-managed')
  f.access.groups.clear()
  f.access.scopeRevision = 2
  assert.deepEqual(f.list(), { scopeRevision: 2, items: [] })
  assert.deepEqual(f.detail(), { scopeRevision: 2, row: null })
  assert.equal(f.lookup(), null)
  f.access.groups.add('test-group')
  f.access.organizationId = 'test-other-org'
  assert.equal(f.lookup(), null)
  assert.deepEqual(f.list().items, [])
  f.access.role = 'viewer'
  assert.throws(f.lookup, { status: 403 })
  assert.throws(f.list, { status: 403 })
  f.access.role = 'admin'
  f.access.permissions = {}
  assert.throws(f.detail, { status: 403 })
  assert.throws(() => f.inventory.lookupSoftwareSnapshot(f.access, 'test-managed'), { status: 403 })
})

test('audit failure blocks writes and every read surface, and permits retry after recovery', () => {
  const f = fixture()
  f.setMode('throw')
  assert.throws(() => f.report(), { status: 503 })
  f.setMode('save')
  assert.equal(f.lookup(), null)
  assert.equal(f.report().status, 'reported')
  const saved = f.lookup()
  for (const mode of ['throw', 'unconfirmed']) {
    f.setMode(mode)
    assert.throws(() => f.report(2, { ...saved, software: [] }), { status: 503 })
    assert.throws(f.list, { status: 503 })
    assert.throws(f.detail, { status: 503 })
    assert.throws(f.lookup, { status: 503 })
  }
  f.setMode('save')
  assert.deepEqual(f.lookup(), saved)
  assert.equal(f.report(2, { ...saved, software: [] }).status, 'reported')
  assert.deepEqual(f.lookup().software, [])
  assert.ok(f.events.some(event => event.action === 'detail' && event.returnedCount === 1))
})

test('list and shared lookup reject client snapshot inputs', () => {
  const f = fixture()
  for (const query of [{ snapshot: {} }, { productId: 'test-editor' }, { productId: undefined, version: '1' }]) {
    assert.throws(() => f.list(query), { status: 400 })
  }
  assert.throws(() => f.inventory.lookupSoftwareSnapshot('test-admin-session', { deviceId: 'test-managed' }),
    { status: 400 })
})
