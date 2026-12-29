import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const original = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const replacement = { ...original, generation: 2, fingerprint: 'b'.repeat(64) }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const forbidden = { status: 403, code: 'forbidden' }
const idle = { state: 'idle' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-watch-turnover-'))
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  return devices => {
    const registry = createRegistry({
      db: join(directory, 'registry.sqlite'),
      devices,
      members: [admin],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Seoul' }],
    })
    registries.push(registry)
    return registry
  }
}

const binding = ({ id, generation }) => ({ id, generation })
const view = registry => registry.reportWatch(admin, original.id, undefined, true)
const readiness = (registry, device, localSequence) =>
  registry.reportReadiness(device.fingerprint, { ...binding(device), localSequence })
const report = (registry, device, sequence) =>
  registry.report(device.fingerprint, { ...binding(device), sequence, os: 'linux', version: '1.0.0' })
const claim = (device, sequence) =>
  ({ ...binding(device), action: 'claim', requestId: randomUUID(), sequence })

function watch(registry, operationId = randomUUID()) {
  return registry.reportWatch(admin, original.id, { action: 'start', operationId, revision: view(registry).revision }).watch
}

function assertOldRequestsDenied(registry, request, start) {
  assert.throws(() => readiness(registry, original, 1), forbidden)
  assert.throws(() => report(registry, original, request.sequence), forbidden)
  assert.throws(() => registry.reportLease(original.fingerprint, request), forbidden)
  assert.throws(() => registry.reportLease(original.fingerprint, start), forbidden)
}

for (const phase of ['leased', 'started']) {
  for (const turnover of ['replacement', 'retirement and re-enrollment']) {
    test(`a ${phase} watch attempt stays generation-bound during ${turnover} with open registries`, t => {
      const open = fixture(t)
      const previous = open([original])
      assert.deepEqual(report(previous, original, 1), { accepted: true })
      const { operationId } = watch(previous)
      const request = claim(original, 2)
      const leased = previous.reportLease(original.fingerprint, request)
      assert.equal(leased.state, 'leased')
      assert.equal(leased.operationId, operationId)
      assert.equal(leased.attempt, 1)
      const start = { ...request, action: 'start', operationId, attempt: leased.attempt }
      if (phase === 'started') {
        t.mock.timers.setTime(epoch + 1_000)
        assert.deepEqual(previous.reportLease(original.fingerprint, start), { ...leased, state: 'started' })
      }
      assert.equal(view(previous).attempts[0].state, phase)

      t.mock.timers.setTime(epoch + 2_000)
      if (turnover === 'retirement and re-enrollment') {
        open([])
        assertOldRequestsDenied(previous, request, start)
      }
      const current = open([replacement])
      const initial = view(current)
      assert.equal(initial.id, original.id)
      assert.equal(initial.generation, replacement.generation)
      assert.equal(initial.watch, null)
      assert.deepEqual(initial.attempts, [])
      assert.deepEqual(readiness(current, replacement, null), {
        state: 'initial', hasReport: false, collectionOutage: false,
      })
      assertOldRequestsDenied(previous, request, start)
      assertOldRequestsDenied(current, request, start)
      assert.throws(() => watch(current, operationId), { status: 409, code: 'stale-watch' })
      const oldStart = { ...start, ...binding(replacement) }
      assert.deepEqual(current.reportLease(replacement.fingerprint, oldStart), idle)

      const nextWatch = watch(current)
      assert.notEqual(nextWatch.operationId, operationId)
      const nextRequest = claim(replacement, 1)
      const nextLease = current.reportLease(replacement.fingerprint, nextRequest)
      assert.equal(nextLease.state, 'leased')
      assert.equal(nextLease.operationId, nextWatch.operationId)
      assert.equal(nextLease.attempt, 1)
      const nextStart = { ...nextRequest, action: 'start', operationId: nextWatch.operationId, attempt: 1 }
      assert.deepEqual(current.reportLease(replacement.fingerprint, nextStart), { ...nextLease, state: 'started' })
      const pending = view(current)
      assert.equal(pending.watch.state, 'waiting')
      assert.equal(pending.attempts[0].state, 'started')

      t.mock.timers.setTime(epoch + 3_000)
      assert.throws(() => report(previous, original, request.sequence), forbidden)
      assert.deepEqual(current.reportLease(replacement.fingerprint, oldStart), idle)
      assert.deepEqual(view(current), { ...pending, asOf: new Date(epoch + 3_000).toISOString() })
      assert.deepEqual(report(current, replacement, 1), { accepted: true })
      const received = view(current)
      assert.equal(received.watch.operationId, nextWatch.operationId)
      assert.equal(received.watch.state, 'received')
      assert.equal(received.watch.sequence, 1)
      assert.deepEqual(received.attempts, [{ ...pending.attempts[0], state: 'received' }])
      assert.throws(() => report(previous, original, request.sequence), forbidden)
      assert.deepEqual(readiness(current, replacement, 1), {
        state: 'current', hasReport: true, collectionOutage: false,
      })
      assert.deepEqual(view(current), received)
    })
  }
}
