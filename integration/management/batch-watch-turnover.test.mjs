import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const original = { id: 'pc-a', name: 'PC A', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const unchanged = { id: 'pc-b', name: 'PC B', site: 's1', generation: 1, fingerprint: 'b'.repeat(64) }
const replacement = { ...original, generation: 2, fingerprint: 'c'.repeat(64) }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const forbidden = { status: 403, code: 'forbidden' }
const missing = { status: 404, code: 'not-found' }
const idle = { state: 'idle' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-watch-turnover-'))
  const registries = new Set()
  function close(registry) {
    registry.close()
    registries.delete(registry)
  }
  t.after(() => {
    for (const registry of registries) close(registry)
    rmSync(directory, { recursive: true, force: true })
  })
  return {
    open(devices) {
      const registry = createRegistry({
        db: join(directory, 'registry.sqlite'),
        devices,
        members: [admin],
        organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 's1', label: 'Seoul' }],
      })
      registries.add(registry)
      return registry
    },
    close,
    at: offset => t.mock.timers.setTime(epoch + offset),
  }
}

function claim(device) {
  return { action: 'claim', id: device.id, generation: device.generation, requestId: randomUUID(), sequence: 1 }
}

function leaseTarget(registry, device, watchId) {
  const request = claim(device)
  const lease = { state: 'leased', operationId: watchId, attempt: 1, expiresAt: iso(60_000) }
  assert.deepEqual(registry.reportLease(device.fingerprint, request), lease)
  return { start: { ...request, action: 'start', operationId: watchId, attempt: lease.attempt }, lease }
}

function report(registry, device) {
  return registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.0.0',
  })
}

test('replacing one batch target fences its old requests while the other original watch completes', t => {
  const { open, close, at } = fixture(t)
  const before = open([original, unchanged])
  const operationId = randomUUID()
  const targets = [original, unchanged].map(({ id }) => ({
    id, editVersion: before.detail(admin, id).device.editVersion,
  }))
  const batch = before.startWatchBatch(admin, { operationId, targets })
  assert.equal(batch.operationId, operationId)
  assert.deepEqual(batch.items.map(({ id, generation, state }) => ({ id, generation, state })), [
    { id: original.id, generation: original.generation, state: 'waiting' },
    { id: unchanged.id, generation: unchanged.generation, state: 'waiting' },
  ])
  const [oldTarget, unchangedTarget] = batch.items
  assert.notEqual(oldTarget.watchId, unchangedTarget.watchId)
  const { start: oldStart } = leaseTarget(before, original, oldTarget.watchId)
  const { start: unchangedStart, lease: unchangedLease } = leaseTarget(before, unchanged, unchangedTarget.watchId)

  at(1_000)
  const current = open([replacement, unchanged])

  function assertIsolation(registry) {
    assert.throws(() => report(registry, original), forbidden)
    assert.throws(() => registry.reportLease(original.fingerprint, oldStart), forbidden)
    assert.throws(() => registry.watchBatch(admin, operationId), missing)
    if (registry === before) {
      assert.throws(() => registry.reportWatch(admin, replacement.id, undefined, true), missing)
      return
    }
    const view = registry.reportWatch(admin, replacement.id, undefined, true)
    assert.equal(view.generation, replacement.generation)
    assert.equal(view.watch, null)
    assert.deepEqual(view.attempts, [])
  }

  assertIsolation(before)
  assertIsolation(current)
  assert.deepEqual(current.reportLease(replacement.fingerprint, {
    ...oldStart, generation: replacement.generation,
  }), idle)
  assert.deepEqual(current.reportLease(replacement.fingerprint, claim(replacement)), idle)

  assert.deepEqual(before.reportLease(unchanged.fingerprint, unchangedStart), {
    ...unchangedLease, state: 'started',
  })
  at(2_000)
  assert.deepEqual(report(current, unchanged), { accepted: true })

  function assertReceived(registry) {
    const { generation, watch, attempts } = registry.reportWatch(admin, unchanged.id, undefined, true)
    assert.equal(generation, unchanged.generation)
    assert.equal(watch.operationId, unchangedTarget.watchId)
    assert.equal(watch.state, 'received')
    assert.equal(watch.finishedAt, iso(2_000))
    assert.equal(watch.sequence, 1)
    assert.deepEqual(attempts, [{
      attempt: 1, state: 'received', sequence: 1, claimedAt: iso(0),
      startedAt: iso(1_000), expiresAt: unchangedLease.expiresAt,
    }])
  }

  assertReceived(before)
  assertReceived(current)
  close(before)
  close(current)

  at(3_000)
  const reopened = open([replacement, unchanged])
  assertIsolation(reopened)
  assert.deepEqual(reopened.reportLease(replacement.fingerprint, claim(replacement)), idle)
  assertReceived(reopened)
})
