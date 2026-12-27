import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const receivedAt = '2026-12-27T00:00:00.000Z'
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['north'] }
const terminal = { version: 7, local: 'allow', effective: 'approval_required' }
const clipboard = { version: 12, local: 'allow', effective: 'deny' }
const observation = { terminal, 'clipboard.text-image': clipboard }
const hidden = { terminal: null, 'clipboard.text-image': null }

function fixture(t, collectionOutages = []) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(receivedAt) })
  const dir = mkdtempSync(join(tmpdir(), 'rete-policy-detail-'))
  let registry
  t.after(() => {
    registry?.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const devices = [
    { id: 'pc1', name: 'North PC', site: 'north', fingerprint: 'a'.repeat(64), generation: 1 },
    { id: 'pc2', name: 'South PC', site: 'south', fingerprint: 'b'.repeat(64), generation: 1 },
  ]
  registry = createRegistry({
    db: join(dir, 'fleet.sqlite'),
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    members: [admin, viewer],
    devices,
    collectionOutages,
  })
  return {
    registry,
    detail: (id = 'pc1') => registry.detail(admin, id, true).device,
    report(policyObservation, sequence = 1) {
      const { id, generation, fingerprint } = devices[0]
      assert.deepEqual(registry.report(fingerprint, {
        id, generation, sequence, os: 'linux', version: '1.0.0',
        ...(policyObservation === undefined ? {} : { policyObservation }),
      }), { accepted: true })
    },
  }
}

test('policy detail requires an administrator and preserves the ordinary scoped response', t => {
  const { registry, report } = fixture(t)
  report(observation)
  const ordinary = registry.detail(admin, 'pc1')
  assert.equal(Object.hasOwn(ordinary.device, 'policyEvidence'), false)
  assert.deepEqual(registry.detail(admin, 'pc1', false), ordinary)
  assert.deepEqual(registry.detail(admin, 'pc1', true), {
    ...ordinary,
    device: {
      ...ordinary.device,
      policyEvidence: {
        terminal: { ...terminal, receivedAt },
        'clipboard.text-image': { ...clipboard, receivedAt },
      },
    },
  })
  assert.deepEqual(registry.detail(admin, 'pc1'), ordinary)
  const viewerDetail = registry.detail(viewer, 'pc1')
  assert.equal(Object.hasOwn(viewerDetail.device, 'policyEvidence'), false)
  assert.throws(() => registry.detail(viewer, 'pc1', true), { status: 403, code: 'forbidden' })
  assert.throws(() => registry.detail({ ...viewer, role: 'admin' }, 'pc1', true),
    { status: 403, code: 'forbidden' })
  assert.throws(() => registry.detail(viewer, 'pc2'), { status: 404, code: 'not-found' })
  assert.throws(() => registry.detail(admin, 'missing', true), { status: 404, code: 'not-found' })
})

test('policy detail uses only the latest report and marks missing modules separately', t => {
  const { detail, report } = fixture(t)
  assert.equal(detail().reportState, 'never-reported')
  assert.deepEqual(detail().policyEvidence, hidden)

  report({ terminal })
  assert.deepEqual(detail().policyEvidence, { ...hidden, terminal: { ...terminal, receivedAt } })

  t.mock.timers.tick(1000)
  report({ 'clipboard.text-image': clipboard }, 2)
  assert.deepEqual(detail().policyEvidence, {
    ...hidden,
    'clipboard.text-image': { ...clipboard, receivedAt: '2026-12-27T00:00:01.000Z' },
  })

  report(undefined, 3)
  assert.equal(detail().reportState, 'normal')
  assert.deepEqual(detail().policyEvidence, hidden)
})

test('policy detail hides a current report when reporting is suspended', t => {
  const { registry, detail, report } = fixture(t)
  report(observation)
  assert.deepEqual(detail().policyEvidence.terminal, { ...terminal, receivedAt })
  registry.controlReport(admin, 'pc1', { action: 'suspend', revision: detail().reportControl.revision })
  assert.equal(detail().reportState, 'normal')
  assert.deepEqual(detail().policyEvidence, hidden)
})

test('policy detail expires after the normal report window', t => {
  const { detail, report } = fixture(t)
  report(observation)
  t.mock.timers.tick(180_000)
  assert.deepEqual(detail().policyEvidence.terminal, { ...terminal, receivedAt })
  t.mock.timers.tick(1)
  assert.equal(detail().reportState, 'delayed')
  assert.deepEqual(detail().policyEvidence, hidden)
})

test('policy detail hides evidence during a collection outage even with a normal report', t => {
  const { detail, report } = fixture(t, [{ site: 'north', lastConfirmedAt: receivedAt }])
  report(observation)
  assert.equal(detail().reportState, 'normal')
  assert.equal(detail().collectionOutage.site.id, 'north')
  assert.deepEqual(detail().policyEvidence, hidden)
})
