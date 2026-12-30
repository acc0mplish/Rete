import assert from 'node:assert/strict'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createPatchOperation } from '../registry/patch-operation.mjs'
import { isSoftwareFixtureId } from '../registry/software-snapshot.mjs'
import { createPackageFixture, packageName } from './patch-package-fixture.mjs'

const admin = 'fixture-admin'
const query = {
  organizationId: 'fixture-org', scopeRevision: 'fixture-scope', approvalRevision: 'fixture-policy',
  deviceId: 'fixture-device', productId: packageName, generation: 1,
}
const input = { ...query, targetVersion: '2' }
const peer = { ...input, deviceId: 'fixture-peer' }
const siteId = 'fixture-site'

export function proveLocalPackagePatch(t) {
  assert.ok(isSoftwareFixtureId(packageName), 'package name must be a registry fixture ID')
  let db
  t.after(() => db?.close())
  const fixture = createPackageFixture(t)
  const devices = new Map()
  const journalPath = join(fixture.dir, 'patch.sqlite')
  let time = 100

  function addDevice(request, activity) {
    const installation = fixture.installation()
    const record = {
      ...request, siteId, allowed: true, activity, reportSequence: 1,
      allowedProducts: new Set([packageName]),
      baseline: { productId: packageName, approvalRevision: request.approvalRevision, approved: true, versions: ['2'] },
      snapshot: {
        deviceId: request.deviceId, generation: request.generation, observedAt: time,
        software: [{ productId: packageName, version: installation.read() }],
        os: 'linux', arch: 'x64', memoryBand: '4-to-8-gib',
      },
    }
    const device = { record, installation, calls: 0 }
    devices.set(request.deviceId, device)
    return device
  }

  function publish({ record, installation }) {
    const version = installation.read()
    record.snapshot.software[0].version = version
    record.snapshot.observedAt = ++time
    record.reportSequence++
  }

  let applyError
  function open(apply) {
    db?.close()
    db = new DatabaseSync(journalPath)
    return createPatchOperation({
      db, now: () => time, maxAgeMs: 50,
      scope: actor => ({
        admin: actor === admin, organizationId: query.organizationId, revision: query.scopeRevision,
        allowed: new Set([siteId]),
      }),
      lookupScoped: request => devices.get(request.deviceId)?.record,
      applyFixture(target) {
        try {
          const device = devices.get(target.deviceId)
          assert.equal(target.productId, packageName)
          assert.equal(target.targetVersion, '2')
          device.calls++
          return apply(device)
        } catch (error) {
          applyError = error
          throw error
        }
      },
      readFixture: target => devices.get(target.deviceId).installation.read(),
    })
  }

  const failedDevice = addDevice(input, 'active')
  const peerDevice = addDevice(peer, 'idle')
  const firstOperation = open(device => {
    if (device === failedDevice) return device.installation.failApply()
    const applied = device.installation.apply()
    publish(device)
    return applied
  })
  const failure = firstOperation.start(admin, input)
  assert.ifError(applyError)
  assert.equal(failure.status, 'failed')
  assert.equal(failure.reason, 'fixture-apply-failed')
  assert.equal(failure.activity, 'active')
  assert.equal(failure.reboot, 'deferred')
  assert.equal(failedDevice.installation.read(), '1')
  const peerResult = firstOperation.start(admin, peer)
  assert.ifError(applyError)
  assert.equal(peerResult.status, 'compliant')
  assert.equal(peerResult.beforeVersion, '1')
  assert.equal(peerResult.fixtureVersion, '2')
  assert.equal(peerResult.reportVersion, '2')
  assert.ok(peerResult.reportSequence > peerResult.beforeSequence)
  assert.ok(peerResult.reportObservedAt > peerResult.startedAt)

  const retry = { ...input, retryOf: failure.attemptId }
  function readInput(request, attemptId) {
    const { targetVersion, retryOf, ...scope } = request
    return { ...scope, attemptId }
  }

  let operation = open(device => device.installation.apply())
  assert.deepEqual(operation.read(admin, readInput(input, failure.attemptId)), failure)
  assert.throws(() => operation.retry(admin, retry), { code: 'attempt-report-not-newer' })
  publish(failedDevice)
  const record = failedDevice.record
  record.approvalRevision = record.baseline.approvalRevision = 'fixture-new-policy'
  record.baseline.approved = false
  const renewed = { ...retry, approvalRevision: record.approvalRevision }
  assert.throws(() => operation.retry(admin, retry), { code: 'approval-changed' })
  assert.throws(() => operation.retry(admin, renewed), { code: 'baseline-unapproved' })
  assert.throws(() => operation.retry(admin, { ...peer, retryOf: failure.attemptId }), { code: 'retry-not-current' })
  assert.equal(failedDevice.calls, 1)
  assert.equal(peerDevice.calls, 1)
  record.baseline.approved = true

  // Install succeeds while report delivery is interrupted.
  const unreported = operation.retry(admin, renewed)
  assert.ifError(applyError)
  assert.equal(unreported.status, 'unknown')
  assert.equal(unreported.reason, 'report-not-newer')
  assert.equal(unreported.fixtureVersion, '2')
  assert.equal(unreported.reportVersion, '1')
  assert.equal(unreported.reportSequence, unreported.beforeSequence)
  assert.equal(unreported.reportObservedAt, unreported.beforeObservedAt)
  assert.equal(unreported.reboot, 'deferred')
  assert.equal(failedDevice.installation.read(), '2')

  operation = open(device => {
    const applied = device.installation.apply()
    publish(device)
    return applied
  })
  assert.deepEqual(operation.read(admin, readInput(renewed, unreported.attemptId)), unreported)
  publish(failedDevice)
  assert.throws(() => operation.retry(admin, renewed), { code: 'retry-not-current' })
  const verified = operation.retry(admin, { ...renewed, retryOf: unreported.attemptId })
  assert.ifError(applyError)
  assert.equal(verified.status, 'compliant')
  assert.equal(verified.retryOf, unreported.attemptId)
  assert.equal(verified.fixtureVersion, '2')
  assert.equal(verified.reportVersion, '2')
  assert.ok(verified.reportSequence > verified.beforeSequence)
  assert.ok(verified.reportObservedAt > verified.startedAt)
  assert.equal(verified.activity, 'active')
  assert.equal(verified.reboot, 'deferred')
  record.activity = 'idle'
  assert.deepEqual(operation.read(admin, readInput(renewed, verified.attemptId)), { ...verified, activity: 'idle' })
  assert.equal(operation.read(admin, readInput(renewed, failure.attemptId)).status, 'failed')
  assert.equal(failedDevice.calls, 3)
  assert.equal(peerDevice.calls, 1)
  assert.equal(peerDevice.installation.read(), '2')
}
