import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createPatchPosture } from './registry/patch-posture.mjs'
import { createSoftwareInventory } from './registry/software-report.mjs'

const deviceId = 'test-device'
const organizationId = 'test-org'
const productId = 'test-editor'
const sibling = 'test-editor-pro'
const approvalRevision = 'fixture-approval'
const approved = '1.2.0'
const observedAt = 1000

function fixture() {
  const device = {
    deviceId, organizationId, groupId: 'test-group', bindingId: 'test-binding',
    generation: 1, management: 'managed', lifecycle: 'active', reportingEnabled: true,
    inventoryConsent: true, consentRevision: 1, policy: 'allow', moduleDecision: 'Allow',
    allowedProducts: new Set([productId, sibling]),
  }
  const reporter = { ...device, permissions: { softwareReport: true } }
  const admin = {
    role: 'admin', permissions: { softwareRead: true }, actorId: 'test-admin', organizationId,
    scopeRevision: 1, groups: new Set([device.groupId]),
  }
  const inventory = createSoftwareInventory({
    readDevice: id => id === deviceId ? device : null,
    listDeviceIds: () => [deviceId],
    resolveReporter: session => session === reporter ? reporter : null,
    resolveAdmin: session => session === admin ? admin : null,
    audit: () => true,
  })
  function report(sequence, software) {
    const snapshot = {
      deviceId, generation: device.generation, observedAt, software,
      os: 'linux', arch: 'arm64', memoryBand: '8-to-16-gib',
    }
    assert.deepEqual(inventory.report(reporter, { sequence, snapshot }), { status: 'reported' })
  }

  function read(now = observedAt) {
    const scopeRevision = `fixture-scope-${admin.scopeRevision}`
    const compare = createPatchPosture({
      scope: principal => ({
        admin: principal === admin, organizationId, revision: scopeRevision, allowed: admin.groups,
      }),
      lookupScoped: target => ({
        organizationId, deviceId, siteId: device.groupId, generation: device.generation,
        allowed: device.allowedProducts.has(target.productId), allowedProducts: device.allowedProducts,
        approvalRevision, baseline: { productId, approvalRevision, approved: true, versions: [approved] },
        snapshot: inventory.lookupSoftwareSnapshot(admin, target.deviceId),
      }),
      now: () => now,
      maxAgeMs: 100,
    })
    return compare(admin, { organizationId, scopeRevision, approvalRevision, deviceId, productId })
  }
  return { device, report, read }
}

function assertUnknown(result, reason) {
  assert.equal(result.status, 'unknown')
  assert.equal(result.reason, reason)
  assert.equal(result.version, null)
  assert.equal(result.observedAt, null)
}

test('inventory comparison binds the exact product and approved version across reports', () => {
  const { report, read } = fixture()
  const other = { productId: sibling, version: approved }
  report(1, [{ productId, version: approved }])
  assert.equal(read().status, 'compliant')
  report(2, [other, { productId, version: '1.1.9' }])
  const behind = read()
  assert.equal(behind.status, 'noncompliant')
  assert.equal(behind.reason, 'version-not-approved')
  assert.equal(behind.version, '1.1.9')
  report(3, [other])
  assertUnknown(read(), 'not-reported')
})

test('inventory evidence expires at the patch freshness boundary', () => {
  const { report, read } = fixture()
  report(1, [{ productId, version: approved }])
  assert.equal(read(observedAt + 99).status, 'compliant')
  assertUnknown(read(observedAt + 100), 'stale-report')
})

for (const transition of ['revoked consent', 'new generation']) {
  test(`inventory discards the previous report on ${transition}`, () => {
    const { device, report, read } = fixture()
    report(1, [{ productId, version: approved }])
    assert.equal(read().status, 'compliant')
    if (transition === 'revoked consent') device.inventoryConsent = false
    else device.generation++
    assertUnknown(read(), 'not-reported')
  })
}
