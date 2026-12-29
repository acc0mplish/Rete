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
const device = { id: 'pc', name: 'PC', site: 'a', generation: 1, fingerprint: 'a'.repeat(64) }
const target = { assetId: device.id, deviceId: device.id, siteId: device.site, generation: device.generation }
const access = { organizationId: organization.id, allowedSites: new Set([device.site]) }
const denied = { code: 'installation-access-denied' }

test('synthetic retirement keeps physical recovery pending until proof and preserves history', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse('2026-05-01T12:00:00.000Z') })
  const directory = mkdtempSync(join(tmpdir(), 'rete-installation-retirement-'))
  const path = join(directory, 'registry.sqlite')
  const config = {
    db: path, devices: [device], organization, members: [member], sites: [{ id: device.site, label: 'A' }],
  }
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  function open(run) {
    const registry = createRegistry(config)
    try {
      const db = new DatabaseSync(path)
      try {
        return run(registry, db, createInstallationLifecycle(db, organization.id))
      } finally {
        db.close()
      }
    } finally {
      registry.close()
    }
  }

  const saved = open((registry, db, journal) => {
    const read = () => journal.read(access, target)
    const operationId = randomUUID()
    const watch = () => registry.reportWatch(member, device.id, undefined, true)
    registry.reportWatch(member, device.id, { action: 'start', operationId, revision: watch().revision })
    const effects = []
    const handoff = createInstallationHandoff(db, registry, organization.id, effect => effects.push(effect))
    const request = {
      access, target, member, fingerprint: device.fingerprint, operationId, sequence: 1,
      enrollmentSequence: read().enrollment.sequence, revision: 0,
    }
    const ticket = handoff.verify(request)
    const input = (action, kind = 'operator-attestation') => ({
      action, operationId: randomUUID(), expectedRevision: read().revision,
      enrollmentSequence: request.enrollmentSequence, proof: { kind, reference: randomUUID() },
    })
    const drafts = [
      ['pause', 'paused'],
      ['mark-lost', 'lost'],
      ['request-physical-check', 'awaiting-physical-check'],
      ['unmanage', 'unmanaged'],
      ['record-removal', 'removed', 'removal-attestation'],
      ['retire', 'retired'],
    ]
    let retirement
    for (const [action, state, proof] of drafts) {
      retirement = input(action, proof)
      const event = journal.record(access, target, retirement)
      assert.equal(event.state, state)
      assert.equal(read().state, state)
      assert.throws(() => handoff.verify({ ...request, revision: event.revision }), denied)
      if (action === 'request-physical-check') {
        assert.throws(() => journal.record(access, target, input('record-removal')),
          { code: 'invalid-installation-event' })
        assert.equal(read().state, 'awaiting-physical-check')
      }
    }
    assert.throws(() => handoff.dispatch(ticket), denied)
    assert.equal(watch().attempts[0].state, 'leased')
    registry.controlReport(member, device.id, { action: 'suspend', revision: watch().revision })
    assert.equal(watch().attempts[0].state, 'closed')
    assert.throws(() => registry.reportLease(device.fingerprint, {
      id: device.id, generation: device.generation, action: 'claim', requestId: randomUUID(), sequence: 1,
    }), { status: 403 })
    assert.deepEqual(effects, [])
    const deletion = input('delete-record')
    assert.throws(() => journal.record(access, target, deletion), { code: 'installation-history-retained' })
    assert.throws(() => db.exec('DELETE FROM installation_lifecycle_event'), /immutable installation lifecycle event/)
    return { view: read(), retirement, deletion }
  })
  open((registry, db, journal) => {
    assert.deepEqual(journal.read(access, target), saved.view)
    assert.deepEqual(journal.record(access, target, saved.retirement), saved.view.events[0])
    assert.throws(() => journal.record(access, target, saved.deletion), { code: 'installation-history-retained' })
    assert.deepEqual(journal.read(access, target), saved.view)
    assert.equal(db.prepare('SELECT active FROM installation WHERE id = ?').get(device.id).active, 1)
    assert.equal(db.prepare('SELECT suspended FROM report_control WHERE id = ? AND generation = ?')
      .get(device.id, device.generation).suspended, 1)
  })
})
