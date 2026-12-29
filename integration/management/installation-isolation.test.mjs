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
const target = { assetId: device.id, deviceId: device.id, siteId: device.site, generation: 1 }

for (const phase of ['before verify', 'before dispatch', 'after start']) {
  test(`lapsed scope fails closed ${phase}`, t => {
    const epoch = Date.parse('2026-05-01T12:00:00.000Z')
    t.mock.timers.enable({ apis: ['Date'], now: epoch })
    const directory = mkdtempSync(join(tmpdir(), 'rete-installation-isolation-'))
    const path = join(directory, 'registry.sqlite')
    const registry = createRegistry({
      db: path, organization, members: [member], devices: [device], sites: [{ id: device.site, label: 'A' }],
    })
    const db = new DatabaseSync(path)
    t.after(() => {
      db.close()
      registry.close()
      rmSync(directory, { recursive: true, force: true })
    })
    const access = {
      organizationId: organization.id, allowedSites: new Set([device.site]),
      expiresAt: new Date(epoch + 1000).toISOString(),
    }
    const journal = createInstallationLifecycle(db, organization.id)
    const operationId = randomUUID()
    const watch = () => registry.reportWatch(member, device.id, undefined, true)
    registry.reportWatch(member, device.id, { action: 'start', operationId, revision: watch().revision })
    const before = journal.read(access, target)
    const request = {
      access, target, member, fingerprint: device.fingerprint, operationId, sequence: 1,
      enrollmentSequence: before.enrollment.sequence, revision: before.revision,
    }
    const effects = []
    const handoff = createInstallationHandoff(db, {
      reportReadiness: (...args) => registry.reportReadiness(...args),
      reportLease: (...args) => registry.reportLease(...args),
      reportWatch(...args) {
        const view = registry.reportWatch(...args)
        if (phase === 'after start' && view.attempts?.at(-1)?.state === 'started') {
          t.mock.timers.setTime(epoch + 1000)
        }
        return view
      },
    }, organization.id, effect => effects.push(effect))
    if (phase === 'before verify') {
      t.mock.timers.setTime(epoch + 1000)
      assert.throws(() => handoff.verify(request), { code: 'not-found' })
      assert.deepEqual(watch().attempts, [])
    } else {
      const ticket = handoff.verify(request)
      if (phase === 'before dispatch') t.mock.timers.setTime(epoch + 1000)
      assert.throws(() => handoff.dispatch(ticket), {
        code: phase === 'after start' ? 'installation-access-denied' : 'not-found',
      })
      assert.equal(watch().attempts[0].state, phase === 'after start' ? 'started' : 'leased')
      assert.throws(() => handoff.dispatch(ticket), { code: 'installation-access-denied' })
    }
    assert.throws(() => journal.record(access, target, {
      action: 'pause', operationId: randomUUID(), expectedRevision: before.revision,
      enrollmentSequence: before.enrollment.sequence,
      proof: { kind: 'operator-attestation', reference: randomUUID() },
    }), { code: 'not-found' })
    const renewed = { ...access, expiresAt: new Date(epoch + 2000).toISOString() }
    assert.deepEqual(journal.read(renewed, target), before)
    assert.deepEqual(effects, [])
  })
}
