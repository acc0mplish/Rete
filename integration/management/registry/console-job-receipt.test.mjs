import assert from 'node:assert/strict'
import { randomUUID } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'
import { reconcileConsoleJobReceipts } from './console-job-receipt.mjs'

const ORG_ID = 'org-console-job'
const SITE_ID = 'site-a'
const DEVICE_ID = 'device-a'
const FINGERPRINT = 'a'.repeat(64)
const ADMIN_A = Object.freeze({
  id: 'admin-a', issuer: 'https://issuer.example', subject: 'admin-a', role: 'admin',
  sites: [SITE_ID], label: 'Admin A',
})
const ADMIN_B = Object.freeze({
  id: 'admin-b', issuer: 'https://issuer.example', subject: 'admin-b', role: 'admin',
  sites: [SITE_ID], label: 'Admin B',
})
const MEMBER_A = Object.freeze({ id: ADMIN_A.id, issuer: ADMIN_A.issuer, subject: ADMIN_A.subject })
const MEMBER_B = Object.freeze({ id: ADMIN_B.id, issuer: ADMIN_B.issuer, subject: ADMIN_B.subject })

function fixture(dbPath, { generation = 1, fingerprint = FINGERPRINT, devices } = {}) {
  return {
    db: dbPath,
    organization: { id: ORG_ID, label: 'Console Job Org' },
    sites: [{ id: SITE_ID, label: 'Site A' }],
    devices: devices ?? [{ id: DEVICE_ID, name: 'Device A', site: SITE_ID, generation, fingerprint }],
    members: [ADMIN_A, ADMIN_B],
    plannedAssets: [],
    enrollmentCandidates: [],
    memberTeams: [],
    versionTargets: {},
  }
}

function tempDatabase(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-job-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return join(directory, 'registry.sqlite')
}

function revisionOf(registry, member = MEMBER_A) {
  return registry.detail(member, DEVICE_ID).device.reportControl.revision
}

function count(dbPath, sql, ...params) {
  const db = new DatabaseSync(dbPath)
  try {
    return Number(db.prepare(sql).get(...params).count)
  } finally {
    db.close()
  }
}

test('stores a receipt atomically with start and cancel commands and replays idempotently', t => {
  const dbPath = tempDatabase(t)
  const registry = createRegistry(fixture(dbPath))
  const revision = revisionOf(registry)
  const editVersion = registry.detail(MEMBER_A, DEVICE_ID).device.editVersion
  const startId = randomUUID()

  const startBody = { action: 'start', operationId: startId, revision }
  const startJob = {
    kind: 'recheck', parentOperationId: null, requestedRevision: revision, editVersion,
  }
  const started = registry.reportWatch(MEMBER_A, DEVICE_ID, startBody, false, startJob)
  assert.equal(started.watch.state, 'waiting')

  const expectedStart = {
    kind: 'recheck',
    parentOperationId: null,
    requestedRevision: revision,
    recordedAt: started.watch.startedAt,
    operationId: startId,
    generation: 1,
    siteId: SITE_ID,
    deviceId: DEVICE_ID,
  }
  assert.deepEqual(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, startId), expectedStart)

  const auditBeforeReplay = count(
    dbPath, 'SELECT COUNT(*) AS count FROM report_watch_audit WHERE operation_id = ?', startId,
  )
  assert.equal(auditBeforeReplay, 1)
  const replayed = registry.reportWatch(MEMBER_A, DEVICE_ID, startBody, false, startJob)
  assert.equal(replayed.watch.startedAt, started.watch.startedAt)
  assert.deepEqual(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, startId), expectedStart)
  assert.equal(count(
    dbPath, 'SELECT COUNT(*) AS count FROM report_watch_audit WHERE operation_id = ?', startId,
  ), auditBeforeReplay)

  const cancelBody = { action: 'cancel', operationId: startId, revision }
  const cancelJob = {
    kind: 'cancel', parentOperationId: startId, requestedRevision: revision,
  }
  const cancelled = registry.reportWatch(MEMBER_A, DEVICE_ID, cancelBody, false, cancelJob)
  assert.equal(cancelled.watch.state, 'cancelled')

  assert.deepEqual(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, startId, true), {
    kind: 'cancel',
    parentOperationId: startId,
    requestedRevision: revision,
    recordedAt: cancelled.watch.finishedAt,
    operationId: startId,
    generation: 1,
    siteId: SITE_ID,
    deviceId: DEVICE_ID,
  })
  assert.deepEqual(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, startId), expectedStart)
  assert.equal(count(
    dbPath, 'SELECT COUNT(*) AS count FROM report_watch_audit WHERE operation_id = ?', startId,
  ), 2)
})

test('rejects mismatched revisions, reused identities, and hides receipts from other actors', t => {
  const dbPath = tempDatabase(t)
  const registry = createRegistry(fixture(dbPath))
  const revision = revisionOf(registry)
  const otherRevision = 'b'.repeat(64)
  const operationId = randomUUID()
  const body = { action: 'start', operationId, revision }
  const job = { kind: 'retry', parentOperationId: null, requestedRevision: revision }
  registry.reportWatch(MEMBER_A, DEVICE_ID, body, false, job)
  const original = registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId)
  assert.equal(original.kind, 'retry')

  assert.throws(
    () => registry.reportWatch(MEMBER_A, DEVICE_ID, body, false, {
      kind: 'retry', parentOperationId: null, requestedRevision: otherRevision,
    }),
    error => error.status === 409,
  )
  assert.throws(
    () => registry.reportWatch(MEMBER_A, DEVICE_ID, body, false, {
      kind: 'recheck', parentOperationId: null, requestedRevision: revision,
    }),
    error => error.status === 409 && error.code === 'receipt-conflict',
  )
  assert.throws(
    () => registry.reportWatch(MEMBER_A, DEVICE_ID, body, false, {
      kind: 'retry', parentOperationId: null, requestedRevision: revision, editVersion: '0'.repeat(64),
    }),
    error => error.status === 409,
  )
  assert.throws(
    () => registry.reportWatch(MEMBER_B, DEVICE_ID, body, false, job),
    error => error.status === 409,
  )
  assert.equal(registry.consoleJobReceipt(MEMBER_B, DEVICE_ID, operationId), null)
  assert.deepEqual(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId), original)
  assert.equal(count(
    dbPath, 'SELECT COUNT(*) AS count FROM report_watch_audit WHERE operation_id = ?', operationId,
  ), 1)
})

test('rolls back report-watch state and audit when receipt persistence fails, then allows retry', t => {
  const dbPath = tempDatabase(t)
  const registry = createRegistry(fixture(dbPath))
  const revision = revisionOf(registry)
  const operationId = randomUUID()
  const body = { action: 'start', operationId, revision }
  const job = { kind: 'recheck', parentOperationId: null, requestedRevision: revision }

  const writer = new DatabaseSync(dbPath)
  try {
    reconcileConsoleJobReceipts(writer)
    writer.exec(`
      CREATE TRIGGER fail_console_job_receipt
      BEFORE INSERT ON console_job_receipt
      BEGIN SELECT RAISE(ABORT, 'receipt-failure'); END;
    `)
  } finally {
    writer.close()
  }

  assert.throws(() => registry.reportWatch(MEMBER_A, DEVICE_ID, body, false, job))
  assert.equal(count(dbPath, 'SELECT COUNT(*) AS count FROM report_watch WHERE operation_id = ?',
    operationId), 0)
  assert.equal(count(dbPath, 'SELECT COUNT(*) AS count FROM report_watch_audit WHERE operation_id = ?',
    operationId), 0)
  assert.equal(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId), null)

  const cleanup = new DatabaseSync(dbPath)
  try {
    cleanup.exec('DROP TRIGGER fail_console_job_receipt')
  } finally {
    cleanup.close()
  }
  const retried = registry.reportWatch(MEMBER_A, DEVICE_ID, body, false, job)
  assert.equal(retried.watch.operationId, operationId)
  assert.equal(count(dbPath, 'SELECT COUNT(*) AS count FROM report_watch_audit WHERE operation_id = ?',
    operationId), 1)
  assert.equal(registry.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId).operationId, operationId)
})

test('does not expose a receipt after device generation turnover', t => {
  const dbPath = tempDatabase(t)
  const first = createRegistry(fixture(dbPath))
  const revision = revisionOf(first)
  const operationId = randomUUID()
  first.reportWatch(
    MEMBER_A, DEVICE_ID,
    { action: 'start', operationId, revision },
    false,
    { kind: 'recheck', parentOperationId: null, requestedRevision: revision },
  )
  assert.equal(first.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId).generation, 1)

  const replacement = createRegistry(fixture(dbPath, { generation: 2, fingerprint: 'c'.repeat(64) }))
  assert.equal(replacement.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId), null)
  assert.equal(replacement.consoleJobReceipt(MEMBER_A, DEVICE_ID, operationId, false), null)
})
