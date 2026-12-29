import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createInstallationHandoff } from './installation-handoff.mjs'
import { createRegistry } from './registry.mjs'
import { createInstallationLifecycle } from './registry/installation-lifecycle.mjs'

const organization = { id: 'synthetic-org', label: 'Synthetic' }
const member = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const device = { id: 'pc', name: 'PC', site: 'site-a', generation: 1, fingerprint: 'a'.repeat(64) }
const access = { organizationId: organization.id, allowedSites: new Set([device.site]) }
const target = { assetId: device.id, deviceId: device.id, siteId: device.site, generation: 1 }
const denied = { code: 'installation-access-denied' }

function fixture(t, afterStartedWatch) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-installation-access-'))
  const path = join(dir, 'registry.db')
  const registry = createRegistry({
    db: path, organization, members: [member], devices: [device],
    sites: [{ id: device.site, label: 'A' }],
  })
  const db = new DatabaseSync(path)
  const writer = new DatabaseSync(path)
  t.after(() => {
    writer.close()
    db.close()
    registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  const lifecycle = createInstallationLifecycle(writer, organization.id)
  const read = () => lifecycle.read(access, target)
  const watch = () => registry.reportWatch(member, device.id, undefined, true)
  const operationId = randomUUID()
  registry.reportWatch(member, device.id, { action: 'start', operationId, revision: watch().revision })
  const effects = []
  const observedRegistry = {
    reportReadiness: (...args) => registry.reportReadiness(...args),
    reportLease: (...args) => registry.reportLease(...args),
    reportWatch(...args) {
      const view = registry.reportWatch(...args)
      if (view.attempts?.at(-1)?.state === 'started') afterStartedWatch?.()
      return view
    },
  }
  const handoff = createInstallationHandoff(db, observedRegistry, organization.id, effect => effects.push(effect))
  return {
    handoff, watch, effects,
    request: {
      access, target, member, fingerprint: device.fingerprint, operationId, sequence: 1,
      revision: read().revision, enrollmentSequence: read().enrollment.sequence,
    },
    record(action, kind = 'operator-attestation') {
      const view = read()
      return lifecycle.record(access, target, {
        operationId: randomUUID(), enrollmentSequence: view.enrollment.sequence,
        expectedRevision: view.revision, action, proof: { kind, reference: randomUUID() },
      })
    },
  }
}

for (const [state, steps] of [
  ['paused', [['pause']]],
  ['lost', [['mark-lost']]],
  ['awaiting-physical-check', [['pause'], ['request-physical-check']]],
  ['disposed', [['mark-lost'], ['request-physical-check'], ['record-disposal', 'disposal-attestation']]],
]) {
  test(state + ' blocks existing tickets and fresh verification', t => {
    const f = fixture(t)
    const ticket = f.handoff.verify(f.request)
    let event
    for (const args of steps) event = f.record(...args)
    assert.equal(event.state, state)
    assert.throws(() => f.handoff.dispatch(ticket), denied)
    assert.throws(() => f.handoff.verify({ ...f.request, revision: event.revision }), denied)
    assert.equal(f.watch().attempts[0].state, 'leased')
    assert.deepEqual(f.effects, [])
  })
}

test('stale enrollment and lifecycle epochs deny even after recovery', t => {
  const f = fixture(t)
  assert.throws(() => f.handoff.verify({
    ...f.request, enrollmentSequence: f.request.enrollmentSequence + 1,
  }), denied)
  assert.deepEqual(f.watch().attempts, [])
  const ticket = f.handoff.verify(f.request)
  f.record('pause')
  f.record('request-physical-check')
  const restored = f.record('confirm-present', 'physical-presence')
  assert.equal(restored.state, 'installed')
  assert.throws(() => f.handoff.dispatch(ticket), denied)
  assert.equal(f.watch().attempts[0].state, 'leased')
  assert.deepEqual(f.effects, [])
})

test('a foreign scope cannot obtain a ticket', t => {
  const f = fixture(t)
  assert.throws(() => f.handoff.verify({
    ...f.request, access: { ...access, organizationId: 'foreign-org' },
  }), { code: 'not-found' })
  assert.deepEqual(f.watch().attempts, [])
})

test('a lifecycle commit after the final watch read invalidates the dispatch snapshot', t => {
  const f = fixture(t, () => f.record('pause'))
  const ticket = f.handoff.verify(f.request)
  assert.throws(() => f.handoff.dispatch(ticket), denied)
  assert.equal(f.watch().attempts[0].state, 'started')
  assert.deepEqual(f.effects, [])
})
