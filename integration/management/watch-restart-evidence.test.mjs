import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'admin', sites: [] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()
const idle = { state: 'idle' }
const forbidden = { status: 403, code: 'forbidden' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-watch-restart-'))
  let registry
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function reopen(device = pc) {
    registry?.close()
    registry = null
    registry = createRegistry({
      db: join(directory, 'registry.sqlite'),
      devices: [device],
      members: [admin],
      organization: { id: 'org', label: 'Organization' },
      sites: [{ id: 's1', label: 'Seoul' }],
    })
  }

  const view = () => registry.reportWatch(admin, pc.id, undefined, true)
  reopen()
  return {
    reopen,
    view,
    at: offset => t.mock.timers.setTime(epoch + offset),
    watch(operationId = randomUUID()) {
      return registry.reportWatch(admin, pc.id, { action: 'start', operationId, revision: view().revision }).watch
    },
    control(action) {
      return registry.controlReport(admin, pc.id, { action, revision: view().revision })
    },
    lease: (body, device = pc) => registry.reportLease(device.fingerprint, body),
    report: (sequence, device = pc) => registry.report(device.fingerprint, {
      id: device.id, generation: device.generation, sequence, os: 'linux', version: '1.0.0',
    }),
  }
}

function claim(sequence, device = pc) {
  return { action: 'claim', id: device.id, generation: device.generation, requestId: randomUUID(), sequence }
}

function startAttempt(f) {
  const { operationId } = f.watch()
  const request = claim(1)
  const leased = { state: 'leased', operationId, attempt: 1, expiresAt: iso(60_000) }
  assert.deepEqual(f.lease(request), leased)
  const start = { ...request, action: 'start', operationId, attempt: 1 }
  f.at(1_000)
  assert.deepEqual(f.lease(start), { ...leased, state: 'started' })
  const attempt = {
    attempt: 1, state: 'started', sequence: 1, claimedAt: iso(0),
    startedAt: iso(1_000), expiresAt: leased.expiresAt,
  }
  assert.deepEqual(f.view().attempts, [attempt])
  return { operationId, request, start, attempt }
}

test('a started attempt survives reopen, accepts its matching report once, and keeps receipt evidence', t => {
  const f = fixture(t)
  const { operationId, request, start, attempt } = startAttempt(f)
  f.reopen()
  assert.equal(f.view().watch.operationId, operationId)
  assert.deepEqual(f.view().attempts, [attempt])
  assert.deepEqual(f.lease(request), idle)
  assert.deepEqual(f.lease(start), idle)
  assert.deepEqual(f.lease(claim(2)), idle)

  f.at(2_000)
  assert.deepEqual(f.report(request.sequence), { accepted: true })
  const received = f.view()
  assert.equal(received.watch.operationId, operationId)
  assert.equal(received.watch.state, 'received')
  assert.equal(received.watch.sequence, request.sequence)
  assert.deepEqual(received.attempts, [{ ...attempt, state: 'received' }])
  f.reopen()
  const reopened = f.view()
  assert.notEqual(reopened.revision, received.revision)
  assert.deepEqual(reopened, { ...received, revision: reopened.revision })
  assert.throws(() => f.report(request.sequence), { status: 409, code: 'invalid-sequence' })
  assert.deepEqual(f.lease(start), idle)
})

test('reopening with a replacement generation cannot carry over a started attempt', t => {
  const f = fixture(t)
  const { operationId, start } = startAttempt(f)
  const replacement = { ...pc, generation: 2, fingerprint: 'b'.repeat(64) }
  f.reopen(replacement)

  const current = f.view()
  assert.equal(current.id, pc.id)
  assert.equal(current.generation, replacement.generation)
  assert.equal(current.watch, null)
  assert.deepEqual(current.attempts, [])
  assert.throws(() => f.lease(start), forbidden)
  assert.throws(() => f.watch(operationId), { status: 409, code: 'stale-watch' })
  assert.deepEqual(f.lease({ ...start, generation: replacement.generation }, replacement), idle)
  assert.deepEqual(f.lease(claim(1, replacement), replacement), idle)
  assert.deepEqual(f.report(1, replacement), { accepted: true })
  assert.equal(f.view().watch, null)
  assert.deepEqual(f.view().attempts, [])
})

test('suspension interrupts a started attempt across reopen and resumption', t => {
  const f = fixture(t)
  const { operationId, request, start, attempt } = startAttempt(f)
  f.at(2_000)
  assert.equal(f.control('suspend').suspended, true)
  f.reopen()

  const interrupted = f.view()
  assert.equal(interrupted.watch.operationId, operationId)
  assert.equal(interrupted.watch.state, 'interrupted')
  assert.deepEqual(interrupted.attempts, [{ ...attempt, state: 'checking' }])
  assert.throws(() => f.lease(start), forbidden)
  assert.throws(() => f.report(request.sequence), forbidden)

  assert.equal(f.control('resume').suspended, false)
  assert.deepEqual(f.lease(start), idle)
  assert.deepEqual(f.lease(claim(request.sequence)), idle)
  assert.deepEqual(f.report(request.sequence), { accepted: true })
  assert.deepEqual(f.view().watch, interrupted.watch)
  assert.deepEqual(f.view().attempts, interrupted.attempts)
})

test('expiry leaves a started attempt checking across reopen and late receipt of the same sequence', t => {
  const f = fixture(t)
  const { operationId, request, start, attempt } = startAttempt(f)
  f.at(60_000)
  f.reopen()

  const expired = f.view()
  assert.equal(expired.watch.state, 'waiting')
  assert.deepEqual(expired.attempts, [{ ...attempt, state: 'checking' }])
  assert.deepEqual(f.lease(start), idle)
  assert.deepEqual(f.lease(claim(2)), idle)

  f.at(61_000)
  assert.deepEqual(f.report(request.sequence), { accepted: true })
  f.reopen()
  const late = f.view()
  assert.equal(late.watch.operationId, operationId)
  assert.equal(late.watch.state, 'received')
  assert.equal(late.watch.sequence, request.sequence)
  assert.deepEqual(late.attempts, expired.attempts)
  assert.deepEqual(f.lease(start), idle)
  assert.deepEqual(f.lease(claim(2)), idle)
})
