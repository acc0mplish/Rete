import assert from 'node:assert/strict'
import { test } from 'node:test'
import { projectSoftwareSnapshot } from './registry/software-snapshot.mjs'
import { createSoftwareInventory } from './registry/software-report.mjs'

const deviceId = 'test-device'
const productId = 'test-editor'
const software = [{ productId, version: '1.2.0' }, { productId: 'test-viewer', version: '3' }]
const snapshot = {
  deviceId, generation: 2, observedAt: 1_800_000_000_000, software,
  os: 'linux', arch: 'arm64', memoryBand: '8-to-16-gib',
}

function fixture() {
  const device = {
    deviceId, organizationId: 'test-org', groupId: 'test-group', bindingId: 'test-binding',
    generation: 2, management: 'managed', lifecycle: 'active', reportingEnabled: true,
    inventoryConsent: true, consentRevision: 1, policy: 'allow', moduleDecision: 'Allow',
    allowedProducts: new Set(software.map(item => item.productId)),
  }
  const reporter = { ...device, permissions: { softwareReport: true } }
  const access = {
    role: 'admin', permissions: { softwareRead: true }, actorId: 'test-admin', organizationId: 'test-org',
    scopeRevision: 1, groups: new Set(['test-group']),
  }
  const events = []
  const registry = createSoftwareInventory({
    readDevice: id => id === deviceId ? device : null,
    listDeviceIds: () => [deviceId],
    resolveReporter: () => reporter,
    resolveAdmin: () => access,
    audit: event => { events.push(event); return true },
  })
  return {
    registry, device, reporter, events,
    report: (sequence, next = snapshot) => registry.report('test-session', { sequence, snapshot: next }).status,
    lookup: () => registry.lookupSoftwareSnapshot('test-admin-session', deviceId),
    detail: () => registry.readSoftwareInventory('test-admin-session', deviceId).row,
    search: query => registry.listSoftwareInventory('test-admin-session', query).items,
  }
}

test('projection allowlists the complete shape and copies accepted values', () => {
  const allowed = new Set(software.map(item => item.productId))
  assert.deepEqual(projectSoftwareSnapshot(snapshot, allowed), snapshot)
  assert.notEqual(projectSoftwareSnapshot(snapshot, allowed).software[0], software[0])
  const missing = { ...snapshot }
  delete missing.memoryBand
  for (const invalid of [
    missing, { ...snapshot, path: '/test/path' }, { ...snapshot, observedAt: '1800000000000' },
    { ...snapshot, generation: 2.1 }, { ...snapshot, os: 'unknown' }, { ...snapshot, arch: 'unknown' },
    { ...snapshot, memoryBand: 16 }, { ...snapshot, deviceId: 'live-device' },
    { ...snapshot, software: [{ ...software[0], account: 'test-account' }] },
    { ...snapshot, software: [{ productId: 'test-other', version: '2' }] },
    { ...snapshot, software: [{ productId, version: '1\n' }] },
    { ...snapshot, software: [software[0], software[0]] }, { ...snapshot, software: Array(1) },
  ]) assert.equal(projectSoftwareSnapshot(invalid, allowed), null)
})

test('unreported and rejected details have unknown installation evidence, then exact version search works', () => {
  const f = fixture()
  assert.equal(f.detail().status, 'unreported')
  assert.equal(f.report(1, { ...snapshot, software: [{ productId: 'test-blocked', version: '1' }] }), 'rejected')
  assert.deepEqual(f.detail(), { deviceId, status: 'rejected', snapshot: null })
  assert.deepEqual(f.search({ productId, version: '1' }), [{ deviceId, status: 'rejected' }])
  assert.equal(f.report(1), 'reported')
  assert.deepEqual(f.search({ productId, version: '1.2.0' }), [{ deviceId, status: 'reported' }])
  assert.deepEqual(f.search({ productId, version: '1.2' }), [])
  const read = f.lookup()
  assert.deepEqual(read, snapshot)
  read.software.length = 0
  assert.deepEqual(f.lookup(), snapshot)
  assert.equal(f.events.some(event => 'snapshot' in event || 'version' in event), false)
})

test('duplicate, reverse, older generation and old binding cannot overwrite the latest report', () => {
  const f = fixture()
  assert.equal(f.report(5), 'reported')
  assert.equal(f.report(5, { ...snapshot, software: [] }), 'rejected')
  assert.equal(f.report(4, { ...snapshot, software: [] }), 'rejected')
  assert.equal(f.report(6, { ...snapshot, generation: 1 }), 'rejected')
  f.reporter.bindingId = 'test-old-binding'
  assert.throws(() => f.report(6), { status: 403 })
  assert.deepEqual(f.lookup(), snapshot)
})

test('omission and allowlist removal discard products and prevent old values from reappearing', () => {
  const f = fixture()
  assert.equal(f.report(1), 'reported')
  assert.equal(f.report(2, { ...snapshot, software: [software[0]] }), 'reported')
  assert.deepEqual(f.lookup().software, [software[0]])
  f.device.allowedProducts.delete(productId)
  f.registry.reconcileDevice(deviceId)
  f.device.allowedProducts.add(productId)
  assert.deepEqual(f.lookup().software, [])
  assert.equal(f.report(1), 'rejected')
  assert.deepEqual(f.lookup().software, [])
})

test('withdrawal clears payload, replacement and retirement discard the entire report', () => {
  const f = fixture()
  f.report(4)
  f.device.inventoryConsent = false
  f.device.consentRevision = 2
  f.registry.reconcileDevice(deviceId)
  f.device.inventoryConsent = true
  assert.equal(f.lookup(), null)
  assert.throws(() => f.report(5), { status: 403 })
  f.reporter.consentRevision = 2
  assert.equal(f.report(4), 'rejected')
  assert.equal(f.report(5), 'reported')

  f.device.generation = 3
  f.device.bindingId = 'test-replacement'
  f.registry.reconcileDevice(deviceId)
  assert.equal(f.lookup(), null)
  assert.throws(() => f.report(6), { status: 403 })
  Object.assign(f.reporter, { generation: 3, bindingId: 'test-replacement' })
  assert.equal(f.report(1, { ...snapshot, generation: 3 }), 'reported')

  f.device.lifecycle = 'retired'
  f.registry.reconcileDevice(deviceId)
  assert.equal(f.detail(), null)
  f.device.lifecycle = 'active'
  assert.equal(f.lookup(), null)
})
