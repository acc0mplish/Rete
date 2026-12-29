import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import test from 'node:test'
import { openRolloutReviewSample } from './tests/rollout-review-sample.mjs'

const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const stale = { status: 409, code: 'stale-rollout-review' }
const count = (db, table) => db.prepare(`SELECT count(*) AS n FROM ${table}`).get().n

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const sample = openRolloutReviewSample()
  t.after(sample.close)
  return { ...sample, time: offset => t.mock.timers.setTime(epoch + offset),
    read: () => sample.review.read(sample.operationId),
    confirm: request => sample.review.confirm(sample.operationId, request) }
}

function selection(page, id, reason = 'attempt-expired', attempt = 1) {
  const { principalId, scopeRevision, snapshotHash } = page
  return { principalId, scopeRevision, snapshotHash, operationId: randomUUID(), reason,
    targets: [{ id, generation: 1, attempt }] }
}

test('SQLite review retains original targets and records a failed-only reason selection once', t => {
  const f = fixture(t)
  const [a, b, c, d] = f.devices
  f.time(1000)
  f.claim(a)
  f.claim(b)
  f.report(d)
  f.time(900_000)
  const page = f.read()
  assert.equal(page.snapshotHash, f.snapshot.snapshotHash)
  assert.equal(page.targetCount, 4)
  assert.equal(page.counts.total, 4)
  assert.equal(page.unbacked, 0)
  assert.deepEqual(page.targets.map(({ id, generation, outcome, attempt }) => [id, generation, outcome, attempt]),
    [[a.id, 1, 'failed', 1], [b.id, 1, 'failed', 1], [c.id, 1, 'unreported', null], [d.id, 1, 'success', 0]])
  assert.ok(page.targets.every(row => !Object.hasOwn(row, 'binding')))
  const request = selection(page, b.id)
  assert.throws(() => f.confirm(selection(page, c.id, 'watch-expired')), stale)
  assert.throws(() => f.confirm(selection(page, d.id)), stale)
  assert.throws(() => f.confirm(selection(page, b.id, 'attempt-closed')), stale)
  assert.throws(() => f.confirm({ ...request, targets: [{ ...request.targets[0], generation: 2 }] }), stale)
  assert.throws(() => f.confirm({ ...request, targets: [{ ...request.targets[0], attempt: 2 }] }), stale)
  assert.throws(() => f.confirm({ ...request, scopeRevision: 'outdated' }), stale)
  assert.equal(count(f.db, 'rollout_retry'), 0)

  const tables = ['report_watch', 'report_watch_batch', 'report_lease']
  const before = tables.map(table => count(f.db, table))
  const saved = f.confirm(request)
  assert.deepEqual(saved.targets, [{ id: b.id, generation: 1 }])
  assert.deepEqual(f.confirm(request), saved)
  assert.throws(() => f.confirm({ ...request, targets: [{ ...request.targets[0], attempt: 2 }] }), stale)
  assert.deepEqual(tables.map(table => count(f.db, table)), before)
  assert.equal(count(f.db, 'rollout_retry'), 1)
  assert.equal(count(f.db, 'rollout_retry_target'), 1)
  const afterward = f.read()
  assert.deepEqual(afterward.retries, [saved])
  assert.deepEqual(afterward.targets, page.targets)
  assert.deepEqual(afterward.counts, page.counts)
})

test('confirmation rechecks actor, site and every original registration before writing', t => {
  const f = fixture(t)
  const [a, b] = f.devices
  f.time(1000)
  f.claim(b)
  f.time(900_000)
  const original = f.read()
  const request = selection(original, b.id)
  f.setAccess(f.other)
  const otherPage = f.read()
  assert.equal(otherPage.block, 'actor-changed')
  assert.throws(() => f.confirm(selection(otherPage, b.id)), stale)
  f.setAccess(f.viewer)
  assert.throws(f.read, { status: 403 })
  assert.throws(() => f.confirm(request), { status: 403 })
  f.setAccess(f.admin, [])
  assert.throws(f.read, { status: 404 })
  assert.throws(() => f.confirm(request), { status: 404 })
  f.setAccess(f.admin)
  const saved = f.confirm(request)
  f.replace({ ...a, generation: 2, fingerprint: 'e'.repeat(64) })
  const replaced = f.read()
  assert.equal(replaced.block, 'registration-changed')
  assert.equal(replaced.targetCount, original.targetCount)
  assert.equal(replaced.snapshotHash, original.snapshotHash)
  assert.deepEqual([replaced.targets[0].id, replaced.targets[0].generation, replaced.targets[0].registration],
    [a.id, 1, 'replaced'])
  assert.deepEqual(replaced.retries, [saved])
  assert.throws(() => f.confirm(selection(replaced, b.id)), stale)
  assert.throws(() => f.confirm({ ...request, scopeRevision: replaced.scopeRevision }), stale)
  assert.equal(count(f.db, 'rollout_retry'), 1)
})

test('a later report supersedes a stale review and replacement reports keep the original generation', t => {
  const f = fixture(t)
  const [a] = f.devices
  const early = f.read()
  assert.equal(early.targets[0].outcome, 'waiting')
  f.time(1000)
  f.report(a)
  f.time(2000)
  const current = f.read()
  assert.equal(current.targets[0].outcome, 'success')
  assert.equal(current.targets[0].sequence, 1)
  assert.throws(() => f.confirm(selection(early, a.id)), stale)
  assert.equal(count(f.db, 'rollout_retry'), 0)
  const replacement = { ...a, generation: 2, fingerprint: 'e'.repeat(64) }
  f.replace(replacement)
  f.time(3000)
  f.report(replacement)
  const late = f.read()
  assert.deepEqual(late.targets[0], { ...current.targets[0], registration: 'replaced' })
  assert.equal(f.db.prepare('SELECT generation FROM rollout_receipt WHERE id = ?').get(a.id).generation, 1)
})

test('synthetic admission history does not change report evidence or retry selection', t => {
  const f = fixture(t)
  const [a] = f.devices
  f.time(1000)
  f.claim(a)
  f.time(900_000)
  const page = f.read()
  const tables = ['report_watch', 'report_watch_batch', 'report_lease', 'rollout_receipt']
  const before = tables.map(table => count(f.db, table))
  const request = selection(page, a.id)
  const retry = f.confirm(request)
  f.review.executeSynthetic({ parentOperationId: f.operationId, operationId: retry.operationId,
    snapshotHash: page.snapshotHash })
  const after = f.read()
  assert.deepEqual(after.targets, page.targets)
  assert.deepEqual(after.counts, page.counts)
  assert.deepEqual(after.retries, [retry])
  assert.deepEqual(after.admissions, [{ operationId: retry.operationId, id: a.id, generation: 1,
    decidedAt: new Date(epoch + 900_000).toISOString(), decision: 'simulated' }])
  assert.deepEqual(tables.map(table => count(f.db, table)), before)
})
