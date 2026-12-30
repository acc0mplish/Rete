import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { createRegistry } from '../registry.mjs'
import { buildAuditChain } from './report-catchup-audit.mjs'
import { makeReportBody } from './report-catchup-receipts.mjs'

const site = 'recovery-lab'
const admin = {
  id: 'admin', label: 'Recovery admin', role: 'admin',
  issuer: 'synthetic-issuer', subject: 'recovery-admin', sites: [site],
}
const devices = ['expired', 'checking', 'received', 'ordinary'].map(name => ({
  id: `recovery-${name}`, name, site, generation: 7,
  fingerprint: createHash('sha256').update(`recovery-window:${name}`).digest('hex'),
}))
const uuid = suffix => `00000000-0000-4000-8000-${String(suffix).padStart(12, '0')}`
const watchLifetimeMs = 900_000

export function recoveryRegistry(path) {
  return createRegistry({
    db: path,
    organization: { id: 'report-recovery-window', label: 'Synthetic recovery window' },
    sites: [{ id: site, label: 'Recovery lab' }],
    members: [admin], devices, syntheticDeviceAudits: true,
  })
}

function createWork(registry, index, start) {
  const device = devices[index]
  const operationId = uuid(index + 1)
  const { revision } = registry.reportWatch(admin, device.id)
  const created = registry.reportWatch(admin, device.id, { action: 'start', operationId, revision })
  assert.equal(created.watch.operationId, operationId)
  assert.equal(created.watch.state, 'waiting')
  assert.equal(Date.parse(created.watch.expiresAt) - Date.parse(created.watch.startedAt), watchLifetimeMs)
  const body = makeReportBody(device, 1)
  const claim = { id: body.id, generation: body.generation, sequence: body.sequence,
    requestId: uuid(index + 11), action: 'claim' }
  const lease = registry.reportLease(device.fingerprint, claim)
  assert.equal(lease.state, 'leased')
  assert.equal(lease.operationId, operationId)
  assert.equal(lease.attempt, 1)
  if (start) {
    const started = registry.reportLease(device.fingerprint, {
      ...claim, action: 'start', operationId, attempt: lease.attempt,
    })
    assert.deepEqual(started, { ...lease, state: 'started' })
  }
  return {
    key: operationId, kind: 'work', operationId, fingerprint: device.fingerprint, body,
    watch: created.watch, lease, expectedAttempt: start ? 'checking' : 'expired',
  }
}

export function preparePending(registry, batches) {
  const work = [createWork(registry, 0, false), createWork(registry, 1, true)]
  const { id, generation, fingerprint } = devices[1]
  const records = buildAuditChain(batches * 4)
  const audit = Array.from({ length: batches }, (_, index) => ({
    key: `audit:${index + 1}`, kind: 'audit', fingerprint,
    body: { id, generation, first: index * 4 + 1, records: records.slice(index * 4, index * 4 + 4) },
  }))
  return [...work, ...audit]
}

function verifyWatch(registry, item, state, attemptState) {
  const { id, generation, sequence } = item.body
  const view = registry.reportWatch(admin, id, undefined, true)
  const { watch, attempts } = view
  assert.equal(view.id, id)
  assert.equal(view.generation, generation)
  assert.equal(watch.operationId, item.operationId)
  assert.equal(watch.startedAt, item.watch.startedAt)
  assert.equal(watch.expiresAt, item.watch.expiresAt)
  assert.equal(watch.state, state)
  assert.equal(watch.sequence, state === 'received' ? sequence : null)
  if (state === 'expired') assert.equal(watch.finishedAt, watch.expiresAt)
  assert.deepEqual(attempts.map(attempt => ({
    attempt: attempt.attempt, state: attempt.state, sequence: attempt.sequence, expiresAt: attempt.expiresAt,
  })), [{ attempt: item.lease.attempt, state: attemptState, sequence, expiresAt: item.lease.expiresAt }])
  const audit = registry.reportWatchAudit(admin, id, new URLSearchParams({ operationId: item.operationId }))
  assert.equal(audit.id, id)
  assert.equal(audit.generation, generation)
  assert.equal(audit.total, 2, 'missing or duplicate watch audit')
  assert.equal(audit.nextCursor, null)
  assert.deepEqual(audit.items.map(event => [event.operationId, event.state, event.sequence]), [
    [item.operationId, state, watch.sequence], [item.operationId, 'waiting', null],
  ])
  if (state === 'expired') assert.ok(audit.items[0].recordedAt >= watch.expiresAt)
  return { operationId: item.operationId, id, generation, watch: state,
    attempt: attemptState, attemptNumber: attempts[0].attempt,
    sequence: watch.sequence, watchAuditEvents: audit.total, expiresAt: watch.expiresAt,
    settledAt: audit.items[0].recordedAt }
}

export function reconcileWork(registry, item) {
  assert.equal(registry.reportReadiness(item.fingerprint, {
    id: item.body.id, generation: item.body.generation, localSequence: null,
  }).hasReport, false, 'held report already collected')
  const expired = verifyWatch(registry, item, 'expired', item.expectedAttempt)
  assert.equal(registry.report(item.fingerprint, item.body).accepted, true)
  assert.throws(() => registry.report(item.fingerprint, item.body), { code: 'invalid-sequence' })
  assert.deepEqual(verifyWatch(registry, item, 'expired', item.expectedAttempt), expired)
  return { ...expired, lateOrdinaryReportAccepted: true }
}

export function receivedControl(registry) {
  const item = createWork(registry, 2, true)
  assert.equal(registry.report(item.fingerprint, item.body).accepted, true)
  return verifyWatch(registry, item, 'received', 'received')
}

export function ordinaryReport(registry, sequence) {
  const device = devices[3]
  assert.equal(registry.report(device.fingerprint, makeReportBody(device, sequence)).accepted, true)
}

export function verifyOrdinaryReports(registry, count) {
  const { id, generation, fingerprint } = devices[3]
  const readiness = registry.reportReadiness(fingerprint, { id, generation, localSequence: count })
  assert.equal(readiness.state, 'current')
  assert.equal(readiness.hasReport, true)
  assert.throws(() => registry.report(fingerprint, makeReportBody(devices[3], count)),
    { code: 'invalid-sequence' })
}

export function replayAudit(registry, item) {
  const { first, records } = item.body
  if (first === 1) {
    assert.throws(() => registry.deviceAudit(item.fingerprint, {
      ...item.body, first: 2, records: records.slice(1),
    }), { code: 'audit-gap' })
  }
  const checkpoint = { next: first + records.length, head: records.at(-1).hash }
  const accepted = registry.deviceAudit(item.fingerprint, item.body)
  assert.deepEqual(accepted, { ...checkpoint, accepted: records.length, duplicate: 0 })
  assert.deepEqual(registry.deviceAudit(item.fingerprint, item.body), {
    ...checkpoint, accepted: 0, duplicate: records.length,
  })
  return accepted
}
