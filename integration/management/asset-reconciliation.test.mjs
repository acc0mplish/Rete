import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { assetReconciliation } from './registry/asset-reconciliation.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'fixture', subject: 'admin', sites: ['north'] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer' }
const organization = { id: 'fixture-org', label: 'Fixture' }
const sites = ['north', 'south'].map(id => ({ id, label: 'Same site name' }))
const planned = { id: 'planned', site: 'north', name: 'Repeated display name' }
const device = { ...planned, id: 'active', generation: 1, fingerprint: 'a'.repeat(64) }
const other = { ...device, id: 'other', site: 'south', fingerprint: 'b'.repeat(64) }

test('registry reconciliation uses exact stable selectors and ignores repeated labels and codes', t => {
  const registry = createRegistry({
    db: ':memory:', organization, sites, members: [admin, viewer],
    devices: [device, other], plannedAssets: [planned],
  })
  t.after(() => registry.close())
  const candidate = {
    organizationId: organization.id, siteId: device.site, assetId: device.id,
    deviceId: device.id, generation: device.generation, displayName: device.name, controlCode: 'repeated',
  }
  const read = overrides => registry[assetReconciliation](admin, { ...candidate, ...overrides })
  assert.deepEqual(read(), { status: 'matched' })
  assert.deepEqual(read({ siteId: other.site, assetId: other.id, deviceId: other.id }), { status: 'matched' })
  assert.deepEqual(read({ assetId: planned.id, deviceId: undefined, generation: undefined }), { status: 'planned' })

  for (const overrides of [
    { organizationId: 'different-org' }, { siteId: 'south' }, { siteId: 'removed' },
    { assetId: other.id, deviceId: other.id }, { assetId: 'absent', deviceId: 'absent' },
    { assetId: 'Active', deviceId: 'Active' }, { assetId: undefined },
    { deviceId: other.id }, { deviceId: 'absent' }, { deviceId: undefined },
    { deviceId: undefined, generation: undefined }, { generation: undefined },
    { generation: 0 }, { generation: 2 }, { generation: '1' },
    { assetId: planned.id, deviceId: planned.id },
  ]) {
    assert.deepEqual(read(overrides), { status: 'review' })
  }
  assert.throws(() => registry[assetReconciliation](null, candidate),
    { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry[assetReconciliation]({ ...viewer, role: 'admin' }, candidate),
    { status: 403, code: 'forbidden' })
  assert.throws(() => registry[assetReconciliation]({ ...admin, subject: viewer.subject }, candidate),
    { status: 403, code: 'no-membership' })
})
