import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import {
  composeMacPermissionStatusReport, createMacPermissionTransition,
} from './mac-permission-transition.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'a', sites: [] }
const common = { arch: 'arm64', space: 'enough', requiredMiB: 128 }
const base = { id: 'mac1', name: 'Test Mac', site: 'lab', generation: 2, fingerprint: 'a'.repeat(64) }

function temporaryDb(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-mac-permission-'))
  const path = join(directory, 'registry.sqlite')
  let registry = null
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    open(device = base) {
      registry?.close()
      registry = createRegistry({
        db: path, devices: [device], members: [admin],
        organization: { id: 'org', label: 'Test' }, sites: [{ id: 'lab', label: 'Lab' }],
      })
      return registry
    },
    close() {
      registry?.close()
      registry = null
    },
  }
}

function report(device, sequence, screen, input) {
  const body = { id: device.id, generation: device.generation, sequence, version: '1.0.0' }
  return composeMacPermissionStatusReport(body, common, { screen, input })
}

function gateFor(registry, device) {
  return createMacPermissionTransition({ registry, admin, device })
}

test('two gates sharing persisted reports only activate their own latest sequence', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 11, 30) })
  const db = temporaryDb(t)
  const registry = db.open()
  const first = gateFor(registry, base)
  const second = gateFor(registry, base)
  const one = first.submit(report(base, 1, 'granted', 'denied'))
  const two = second.submit(report(base, 2, 'granted', 'granted'))
  assert.equal(one.accepted, true)
  assert.equal(two.accepted, true)
  assert.equal(one.state.confirmed.receivedAt, two.state.confirmed.receivedAt)
  assert.deepEqual(first.state().availability, { viewing: false, input: false })
  assert.deepEqual(second.state().availability, { viewing: true, input: true })
  const reopened = gateFor(db.open(), base)
  assert.deepEqual(reopened.state().availability, { viewing: false, input: false })
  assert.equal(reopened.submit(report(base, 2, 'granted', 'granted')).reason, 'duplicate-report')
  assert.deepEqual(reopened.submit(report(base, 3, 'denied', 'granted')).state.availability,
    { viewing: false, input: true })
})

test('reopen preserves sequence proof but gates availability until a fresh report is confirmed', t => {
  const db = temporaryDb(t)
  let registry = db.open()
  let gate = gateFor(registry, base)
  assert.equal(gate.submit(report(base, 1, 'granted', 'denied')).accepted, true)
  const second = gate.submit(report(base, 2, 'restart-required', 'granted'))
  assert.equal(second.accepted, true)
  assert.deepEqual(second.state.availability, { viewing: false, input: true })
  db.close()

  registry = db.open()
  gate = gateFor(registry, base)
  const reopened = gate.state()
  assert.equal(reopened.awaitingReport, true)
  assert.equal(reopened.confirmed, null)
  assert.deepEqual(reopened.diagnosis, { screen: 'restart-required', input: 'granted' })
  assert.deepEqual(reopened.availability, { viewing: false, input: false })
  assert.deepEqual(reopened.actualUse, { viewing: 'unverified', input: 'unverified' })

  assert.throws(
    () => registry.report(base.fingerprint, { ...report(base, 3, 'granted', 'granted'), generation: 1 }),
    { status: 403, code: 'forbidden' },
  )
  assert.throws(
    () => registry.report(base.fingerprint, report(base, 2, 'granted', 'granted')),
    { status: 409, code: 'invalid-sequence' },
  )
  assert.throws(
    () => registry.report(base.fingerprint, report(base, 1, 'granted', 'granted')),
    { status: 409, code: 'invalid-sequence' },
  )

  assert.equal(gate.submit(report({ ...base, generation: 1 }, 3, 'granted', 'granted')).reason, 'stale-generation')
  assert.equal(gate.submit(report(base, 2, 'granted', 'granted')).reason, 'duplicate-report')
  assert.equal(gate.submit(report(base, 1, 'granted', 'granted')).reason, 'out-of-order-report')
  assert.equal(gate.state().awaitingReport, true)
  assert.deepEqual(gate.state().availability, { viewing: false, input: false })

  const fresh = gate.submit(report(base, 3, 'granted', 'granted'))
  assert.equal(fresh.accepted, true)
  assert.equal(fresh.state.confirmed.sequence, 3)
  assert.deepEqual(fresh.state.availability, { viewing: true, input: true })
  const duplicate = gate.submit(report(base, 3, 'denied', 'denied'))
  assert.equal(duplicate.reason, 'duplicate-report')
  assert.deepEqual(duplicate.state.availability, { viewing: true, input: true })
  db.close()

  registry = db.open()
  gate = gateFor(registry, base)
  assert.equal(gate.state().awaitingReport, true)
  assert.deepEqual(gate.state().diagnosis, { screen: 'granted', input: 'granted' })
  assert.deepEqual(gate.state().availability, { viewing: false, input: false })
  const revoked = gate.submit(report(base, 4, 'denied', 'granted'))
  assert.deepEqual(revoked.state.availability, { viewing: false, input: true })
})

test('replacement generation after restart rejects prior generation and requires a new report', t => {
  const db = temporaryDb(t)
  const next = { ...base, generation: 3, fingerprint: 'b'.repeat(64) }
  let registry = db.open(base)
  let gate = gateFor(registry, base)
  assert.equal(gate.submit(report(base, 1, 'granted', 'granted')).accepted, true)
  assert.equal(gate.submit(report(base, 2, 'granted', 'granted')).accepted, true)
  assert.deepEqual(gate.state().availability, { viewing: true, input: true })
  db.close()

  registry = db.open(next)
  gate = gateFor(registry, next)
  const reopened = gate.state()
  assert.equal(reopened.generation, next.generation)
  assert.equal(reopened.awaitingReport, true)
  assert.equal(reopened.confirmed, null)
  assert.deepEqual(reopened.diagnosis, { screen: 'unknown', input: 'unknown' })
  assert.deepEqual(reopened.availability, { viewing: false, input: false })

  assert.throws(
    () => registry.report(base.fingerprint, report(base, 3, 'granted', 'granted')),
    { status: 403, code: 'forbidden' },
  )
  assert.throws(
    () => registry.report(next.fingerprint, report(base, 3, 'granted', 'granted')),
    { status: 403, code: 'forbidden' },
  )
  const old = gate.submit(report(base, 3, 'granted', 'granted'))
  assert.equal(old.accepted, false)
  assert.equal(old.reason, 'stale-generation')
  assert.equal(gate.state().awaitingReport, true)
  assert.deepEqual(gate.state().availability, { viewing: false, input: false })

  const fresh = gate.submit(report(next, 1, 'granted', 'restart-required'))
  assert.equal(fresh.accepted, true)
  assert.deepEqual(fresh.state.diagnosis, { screen: 'granted', input: 'restart-required' })
  assert.deepEqual(fresh.state.availability, { viewing: true, input: false })
  assert.equal(fresh.state.confirmed.generation, next.generation)
  const restored = gate.submit(report(next, 2, 'granted', 'granted'))
  assert.deepEqual(restored.state.availability, { viewing: true, input: true })
  db.close()

  registry = db.open(next)
  gate = gateFor(registry, next)
  assert.equal(gate.state().awaitingReport, true)
  assert.deepEqual(gate.state().diagnosis, { screen: 'granted', input: 'granted' })
  assert.deepEqual(gate.state().availability, { viewing: false, input: false })
  assert.equal(gate.submit(report(next, 2, 'denied', 'denied')).reason, 'duplicate-report')
  assert.equal(gate.submit(report(next, 1, 'denied', 'denied')).reason, 'out-of-order-report')
  assert.equal(gate.submit(report(base, 3, 'denied', 'denied')).reason, 'stale-generation')
  assert.equal(gate.state().awaitingReport, true)
  const updated = gate.submit(report(next, 3, 'denied', 'granted'))
  assert.equal(updated.accepted, true)
  assert.deepEqual(updated.state.availability, { viewing: false, input: true })
})
