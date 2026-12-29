import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createInstallationHandoff } from './installation-handoff.mjs'
import { createRegistry } from './registry.mjs'

const organization = { id: 'synthetic-org', label: 'Synthetic' }
const member = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const device = { id: 'pc', name: 'PC', site: 'site-a', generation: 1, fingerprint: 'a'.repeat(64) }
const other = { ...device, id: 'other-pc', fingerprint: 'b'.repeat(64) }
const denied = { code: 'installation-access-denied' }

function fixture(t, record) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-01T12:00:00.000Z') })
  const dir = mkdtempSync(join(tmpdir(), 'rete-installation-authority-'))
  const path = join(dir, 'registry.db')
  const config = {
    db: path, organization, members: [member], sites: [{ id: device.site, label: 'A' }],
  }
  let registry = createRegistry({ ...config, devices: [device, other] })
  const db = new DatabaseSync(path)
  t.after(() => {
    registry.close()
    db.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const operationId = randomUUID()
  const watch = () => registry.reportWatch(member, device.id, undefined, true)
  registry.reportWatch(member, device.id, { action: 'start', operationId, revision: watch().revision })
  const effects = []
  const handoff = createInstallationHandoff(db, registry, organization.id, effect => {
    record?.(effect, path)
    effects.push(effect)
  })
  const request = {
    access: { organizationId: organization.id, allowedSites: new Set([device.site]) },
    target: { assetId: device.id, deviceId: device.id, siteId: device.site, generation: 1 },
    member, fingerprint: device.fingerprint, operationId, sequence: 1, revision: 0,
    enrollmentSequence: db.prepare('SELECT sequence FROM enrollment_event WHERE id = ?').get(device.id).sequence,
  }
  return {
    handoff, request, watch, effects,
    suspend() {
      registry.controlReport(member, device.id, { action: 'suspend', revision: watch().revision })
    },
    cancel() {
      registry.reportWatch(member, device.id, { action: 'cancel', operationId, revision: watch().revision })
    },
    replace() {
      const replacement = createRegistry({
        ...config, devices: [{ ...device, generation: 2, fingerprint: 'c'.repeat(64) }, other],
      })
      replacement.close()
    },
    corruptLeaseAudit() {
      db.exec("DELETE FROM report_lease_audit WHERE state = 'leased'")
    },
  }
}

test('real watch and lease prove one local effect under the registry write lock', t => {
  const f = fixture(t, (_, path) => {
    const contender = new DatabaseSync(path, { timeout: 0 })
    try {
      assert.throws(() => contender.exec('BEGIN IMMEDIATE'), error => (error.errcode & 0xff) === 5)
    } finally {
      contender.close()
    }
  })
  const ticket = f.handoff.verify(f.request)
  assert.deepEqual(ticket, {})
  assert.deepEqual(f.effects, [])
  assert.equal(f.watch().attempts[0].state, 'leased')
  f.handoff.dispatch(ticket)
  assert.equal(f.watch().attempts[0].state, 'started')
  assert.deepEqual(f.effects, [{
    deviceId: device.id, generation: 1, operationId: f.request.operationId, attempt: 1,
  }])
  assert.throws(() => f.handoff.dispatch(ticket), denied)
  assert.throws(() => f.handoff.dispatch({}), denied)
  assert.equal(f.effects.length, 1)
})

test('registry rejects the key of another registered device before claiming', t => {
  const f = fixture(t)
  assert.throws(() => f.handoff.verify({ ...f.request, fingerprint: other.fingerprint }),
    { status: 403, code: 'forbidden' })
  assert.deepEqual(f.watch().attempts, [])
  assert.deepEqual(f.effects, [])
})

test('report suspension denies both outstanding and new verification', t => {
  const f = fixture(t)
  const ticket = f.handoff.verify(f.request)
  f.suspend()
  assert.throws(() => f.handoff.dispatch(ticket), denied)
  assert.throws(() => f.handoff.verify(f.request), denied)
  assert.equal(f.watch().attempts[0].state, 'closed')
  assert.deepEqual(f.effects, [])
})

for (const [name, invalidate] of [
  ['watch cancellation', f => f.cancel()],
  ['lease expiry', (_, t) => t.mock.timers.tick(60_000)],
  ['credential replacement', f => f.replace()],
  ['lease audit loss', f => f.corruptLeaseAudit()],
]) {
  test(name + ' blocks local dispatch after verification', t => {
    const f = fixture(t)
    const ticket = f.handoff.verify(f.request)
    invalidate(f, t)
    assert.throws(() => f.handoff.dispatch(ticket))
    assert.throws(() => f.handoff.dispatch(ticket), denied)
    assert.deepEqual(f.effects, [])
  })
}
