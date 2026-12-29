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

const organization = { id: 'org', label: 'Synthetic' }
const member = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const original = { id: 'pc', name: 'PC', site: 'a', generation: 1, fingerprint: 'a'.repeat(64) }
const replacement = { ...original, generation: 2, fingerprint: 'b'.repeat(64) }
const access = { organizationId: organization.id, allowedSites: new Set(['a']) }
const target = generation => ({ deviceId: original.id, assetId: original.id, siteId: 'a', generation })
const missing = { code: 'not-found' }

for (const retireFirst of [false, true]) {
  test(`old authority cannot affect a replacement (retire first: ${retireFirst})`, t => {
    const epoch = Date.parse('2026-05-01T12:00:00.000Z')
    t.mock.timers.enable({ apis: ['Date'], now: epoch })
    const directory = mkdtempSync(join(tmpdir(), 'rete-installation-replacement-'))
    const path = join(directory, 'registry.sqlite')
    const connections = []
    t.after(() => {
      for (const connection of connections.reverse()) connection.close()
      rmSync(directory, { recursive: true, force: true })
    })
    const open = devices => {
      const registry = createRegistry({
        db: path, devices, organization, members: [member], sites: [{ id: 'a', label: 'A' }],
      })
      connections.push(registry)
      return registry
    }
    const previous = open([original])
    const db = new DatabaseSync(path)
    connections.push(db)
    const journal = createInstallationLifecycle(db, organization.id)
    const watch = registry => registry.reportWatch(member, original.id, undefined, true)
    const effects = []
    function start(registry, device) {
      const operationId = randomUUID()
      registry.reportWatch(member, device.id, { action: 'start', operationId, revision: watch(registry).revision })
      const { enrollment, revision } = journal.read(access, target(device.generation))
      return { access, target: target(device.generation), member, fingerprint: device.fingerprint,
        enrollmentSequence: enrollment.sequence, revision, operationId, sequence: 1 }
    }
    const handoff = createInstallationHandoff(db, previous, organization.id, effect => effects.push(effect))
    const request = start(previous, original)
    const ticket = handoff.verify(request)
    const claim = { id: original.id, generation: 1, sequence: 1, action: 'claim', requestId: randomUUID() }
    const confirmation = {
      enrollmentSequence: request.enrollmentSequence, expectedRevision: 2, action: 'confirm-present',
      operationId: randomUUID(), proof: { kind: 'physical-presence', reference: randomUUID() },
    }
    journal.record(access, request.target, {
      ...confirmation, expectedRevision: 0, operationId: randomUUID(), action: 'mark-lost',
      proof: { kind: 'operator-attestation', reference: randomUUID() },
    })
    const pending = journal.record(access, request.target, {
      ...confirmation, expectedRevision: 1, operationId: randomUUID(), action: 'request-physical-check',
      proof: { kind: 'operator-attestation', reference: randomUUID() },
    })
    assert.equal(pending.state, 'awaiting-physical-check')
    const rows = db.prepare('SELECT * FROM installation_lifecycle_event WHERE generation = 1 ORDER BY revision')
    const saved = rows.all()
    if (retireFirst) {
      open([])
      assert.throws(() => journal.read(access, request.target), missing)
    }
    const current = open([replacement])
    assert.equal(journal.read(access, target(2)).enrollment.kind, retireFirst ? 'reactivated' : 'replaced')
    const nextRequest = start(current, replacement)
    const nextHandoff = createInstallationHandoff(db, current, organization.id, effect => effects.push(effect))
    const nextTicket = nextHandoff.verify(nextRequest)
    const before = watch(current)
    assert.throws(() => handoff.dispatch(ticket), missing)
    assert.throws(() => nextHandoff.verify(request), missing)
    assert.throws(() => journal.record(access, request.target, confirmation), missing)
    assert.throws(() => journal.record(access, target(2), confirmation), { code: 'stale-enrollment' })
    for (const registry of [previous, current]) {
      assert.throws(() => registry.reportLease(original.fingerprint, claim), { status: 403 })
      assert.throws(() => registry.report(original.fingerprint, {
        id: original.id, generation: 1, sequence: 1, os: 'linux', version: '1.0.0',
      }), { status: 403 })
    }
    assert.deepEqual(watch(current), before)
    assert.deepEqual(rows.all(), saved)
    assert.deepEqual(effects, [])
    nextHandoff.dispatch(nextTicket)
    assert.deepEqual(effects, [{
      deviceId: original.id, generation: 2, operationId: nextRequest.operationId, attempt: 1,
    }])
  })
}
