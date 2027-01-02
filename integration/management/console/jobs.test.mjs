import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'
import { reconcileReports } from '../registry/reports.mjs'
import { RequestError } from '../server/http.mjs'
import { jobs } from './jobs.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const otherAdmin = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const second = { ...pc, id: 'pc2', name: 'PC 2', fingerprint: 'b'.repeat(64) }
const op1 = '12345678-abcd-4abc-8abc-123456789001'
const op2 = '12345678-abcd-4abc-8abc-123456789002'
const op3 = '12345678-abcd-4abc-8abc-123456789003'
const op4 = '12345678-abcd-4abc-8abc-123456789004'
const op5 = '12345678-abcd-4abc-8abc-123456789005'
const start = Date.parse('2026-05-01T12:00:00.000Z')
const preflight = {
  arch: 'x64', requiredMiB: 128, space: 'enough', install: 'user',
  service: 'not-applicable', tray: 'running', session: 'active',
}

function setup(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dir = mkdtempSync(join(tmpdir(), 'rete-console-jobs-'))
  const registryDb = join(dir, 'registry.db')
  const consoleDb = join(dir, 'console.db')
  const registries = []
  const handles = []
  t.after(() => {
    for (const handle of handles) {
      try { handle.close() } catch { /* already closed */ }
    }
    for (const registry of registries.reverse()) {
      try { registry.close() } catch { /* already closed */ }
    }
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    consoleDb,
    registryDb,
    openRegistry(device = pc) {
      const registry = createRegistry({
        db: registryDb,
        organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
        devices: [device, second],
        members: [admin, otherAdmin, viewer],
      })
      registries.push(registry)
      return registry
    },
    openConsole() {
      const db = new DatabaseSync(consoleDb)
      handles.push(db)
      return db
    },
  }
}

function context({ registry, db, member = admin, allowed = true, audit }) {
  const session = registry.me(member)
  return {
    db,
    member,
    session,
    registry,
    config: {},
    sessionRevision: session.scopeRevision,
    now: Date.now(),
    admin: allowed,
    audit,
    requireAdmin() {
      if (!allowed) throw new RequestError(403, 'forbidden')
    },
  }
}

function call(ctx, action, payload) {
  ctx.db.exec('BEGIN IMMEDIATE')
  try {
    const result = jobs(ctx, action, payload)
    ctx.db.exec('COMMIT')
    return result
  } catch (error) {
    ctx.db.exec('ROLLBACK')
    throw error
  }
}

function snapshotSqlite(db) {
  const tables = db.prepare(`
    SELECT name FROM sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%' ORDER BY name
  `).all()
  return Object.fromEntries(tables.map(({ name }) =>
    [name, db.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all()]))
}

function insertRow(db, table, row) {
  const columns = Object.keys(row)
  const sql = `INSERT INTO "${table}" (${columns.map(column => `"${column}"`).join(', ')}) VALUES (${columns.map(() => '?').join(', ')})`
  db.prepare(sql).run(...columns.map(column => row[column]))
}

function replaceBindingEvidence(db, binding, rows) {
  db.prepare('DELETE FROM report_watch_evidence WHERE binding = ?').run(binding)
  for (const row of rows) insertRow(db, 'report_watch_evidence', row)
}

function resetCache(env, db) {
  try { db.close() } catch { /* already closed */ }
  for (const suffix of ['', '-wal', '-shm', '-journal']) {
    rmSync(env.consoleDb + suffix, { force: true })
  }
  return env.openConsole()
}

function revision(registry, id = pc.id) {
  return registry.detail(admin, id).device.reportControl.revision
}

function editVersion(registry, id = pc.id) {
  return registry.detail(admin, id).device.editVersion
}

function report(registry, sequence, extra = {}) {
  return registry.report(pc.fingerprint, {
    id: pc.id,
    generation: pc.generation,
    sequence,
    os: 'windows',
    version: '1.0.0',
    ...extra,
  })
}

function assertReceivedPreflight(snapshot, { operationId, sequence, at, expected = preflight }) {
  assert.equal(snapshot.status, 'confirmed')
  assert.equal(snapshot.retryable, false)
  assert.equal(snapshot.watch.operationId, operationId)
  assert.equal(snapshot.watch.state, 'received')
  assert.equal(snapshot.watch.sequence, sequence)
  assert.equal(snapshot.watch.finishedAt, new Date(at).toISOString())
  assert.equal(snapshot.preflightSource, 'report')
  assert.equal(snapshot.preflightFresh, true)
  assert.equal(snapshot.preflight.receivedAt, new Date(at).toISOString())
  assert.deepEqual({ ...snapshot.preflight, receivedAt: undefined }, { ...expected, receivedAt: undefined })
}

function assertConfirmedReportEvidence(snapshot, at) {
  assertReceivedPreflight(snapshot, { operationId: op1, sequence: 1, at })
}

function assertReceivedWithoutPreflight(snapshot, { operationId, sequence, at }) {
  assert.equal(snapshot.status, 'failed')
  assert.equal(snapshot.retryable, true)
  assert.equal(snapshot.watch.operationId, operationId)
  assert.equal(snapshot.watch.state, 'received')
  assert.equal(snapshot.watch.sequence, sequence)
  assert.equal(snapshot.watch.finishedAt, new Date(at).toISOString())
  assert.equal(snapshot.preflight, null)
  assert.equal(snapshot.preflightSource, null)
  assert.equal(snapshot.preflightFresh, false)
}

function assertUnavailable(error) {
  assert.ok(error instanceof RequestError, `expected RequestError, got ${error}`)
  assert.equal(error.status, 503)
  assert.equal(error.code, 'unavailable')
  assert.doesNotMatch(error.message, /no transaction/i)
  return true
}

function seedReceivedWatchWithStaleEvidence(t, { registry, db, inspect }) {
  let currentRegistry = registry
  const audit = []
  const make = () => context({ registry: currentRegistry, db, audit: (...args) => audit.push(args) })
  const firstAt = start + 1_000
  const currentAt = start + 3_000
  const currentPreflight = { ...preflight, requiredMiB: 256 }

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(firstAt)
  report(registry, 1, { preflight })
  assertConfirmedReportEvidence(call(make(), 'jobs.read', { deviceId: pc.id }), firstAt)

  const first = inspect.prepare('SELECT binding FROM report_watch_evidence LIMIT 1').get()
  assert.ok(first, 'expected evidence for the first received watch')
  const binding = first.binding
  const oldRows = inspect.prepare('SELECT * FROM report_watch_evidence WHERE binding = ?').all(binding)
  assert.equal(oldRows.length > 0, true)
  assert.equal(oldRows.every(row => row.operation_id === op1), true)

  t.mock.timers.setTime(start + 2_000)
  const restarted = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
  })
  assert.equal(restarted.watch.operationId, op2)
  assert.equal(restarted.watch.state, 'waiting')

  t.mock.timers.setTime(currentAt)
  report(registry, 2, { preflight: currentPreflight })
  const currentRows = inspect.prepare('SELECT * FROM report_watch_evidence WHERE binding = ?').all(binding)
  assert.equal(currentRows.some(row => row.operation_id === op2 && row.sequence === 2), true)
  replaceBindingEvidence(inspect, binding, oldRows)
  const staleRows = inspect.prepare('SELECT * FROM report_watch_evidence WHERE binding = ?').all(binding)
  assert.equal(staleRows.length, oldRows.length)
  assert.equal(staleRows.every(row => row.operation_id === op1), true)
  const watch = inspect.prepare('SELECT state FROM report_watch WHERE operation_id = ?').get(op2)
  assert.equal(watch.state, 'received')

  return {
    audit,
    currentAt,
    currentPreflight,
    make,
    setRegistry(next) { currentRegistry = next },
  }
}

test('requires admin, rejects malformed payloads, and reads an idle truthful snapshot', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = (member = admin, allowed = true) =>
    context({ registry, db, member, allowed, audit: (...args) => audit.push(args) })

  const idle = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.deepEqual(idle, {
    deviceId: pc.id,
    generation: 1,
    revision: revision(registry),
    editVersion: editVersion(registry),
    status: 'idle',
    watch: null,
    attempts: [],
    retryable: false,
    retryOf: null,
    enrolled: true,
    preflight: null,
    preflightFresh: false,
    preflightSource: null,
    asOf: new Date(start).toISOString(),
  })
  assert.deepEqual(audit, [])

  assert.throws(() => call(make(viewer, false), 'jobs.read', { deviceId: pc.id }),
    error => error instanceof RequestError && error.status === 403 && error.code === 'forbidden')
  assert.throws(() => call(make(), 'jobs.unknown', { deviceId: pc.id }),
    error => error instanceof RequestError && error.status === 404 && error.code === 'not-found')
  assert.throws(() => call(make(), 'jobs.read', { deviceId: 'missing' }),
    error => error instanceof RequestError && error.status === 404 && error.code === 'not-found')

  const goodRevision = revision(registry)
  const invalidPayloads = [
    ['jobs.read', null],
    ['jobs.read', []],
    ['jobs.read', { deviceId: pc.id, extra: true }],
    ['jobs.read', { deviceId: 'bad id' }],
    ['jobs.start', { deviceId: pc.id, generation: 1, revision: goodRevision }],
    ['jobs.start', { deviceId: pc.id, generation: 0, revision: goodRevision, operationId: op1 }],
    ['jobs.start', { deviceId: pc.id, generation: '1', revision: goodRevision, operationId: op1 }],
    ['jobs.start', { deviceId: pc.id, generation: 1, revision: goodRevision.toUpperCase(), operationId: op1 }],
    ['jobs.start', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, editVersion: 'A'.repeat(64),
    }],
    ['jobs.start', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, editVersion: 'a'.repeat(63),
    }],
    ['jobs.start', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, editVersion: 1,
    }],
    ['jobs.start', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, editVersion: undefined,
    }],
    ['jobs.start', { deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1.toUpperCase() }],
    ['jobs.start', { deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, extra: 1 }],
    ['jobs.cancel', { deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, parentOperationId: op2 }],
    ['jobs.cancel', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, editVersion: 'a'.repeat(64),
    }],
    ['jobs.retry', { deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1 }],
    ['jobs.retry', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, parentOperationId: op1,
    }],
    ['jobs.retry', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, parentOperationId: 'bad',
    }],
    ['jobs.retry', {
      deviceId: pc.id, generation: 1, revision: goodRevision, operationId: op1, parentOperationId: op2,
      editVersion: 'A'.repeat(64),
    }],
  ]
  for (const [action, payload] of invalidPayloads) {
    assert.throws(() => call(make(), action, payload),
      error => error instanceof RequestError && error.status === 400 && error.code === 'invalid-job')
  }
})

test('start waits, replays idempotently, enforces CAS/generation, and only the owner can cancel', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = (member = admin, allowed = true) =>
    context({ registry, db, member, allowed, audit: (...args) => audit.push(args) })
  const current = revision(registry)

  assert.throws(() => call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 2, revision: current, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')

  const started = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.equal(started.status, 'pending')
  assert.equal(started.watch.operationId, op1)
  assert.equal(started.watch.state, 'waiting')
  assert.equal(started.watch.canCancel, true)
  assert.equal(started.retryable, false)
  assert.equal(started.retryOf, null)
  assert.equal(started.revision, current)
  assert.equal(audit.length, 1)
  assert.equal(audit[0][0], 'jobs.start')
  assert.equal(audit[0][1], pc.id)
  assert.equal(audit[0].every(value => typeof value === 'string'), true)
  assert.match(audit[0][2], new RegExp(op1))
  assert.doesNotMatch(audit[0][2], /Admin|PC 1/)

  const replay = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.deepEqual(replay.watch, started.watch)
  assert.equal(audit.length, 1)
  const alternateRevision = current === 'e'.repeat(64) ? 'd'.repeat(64) : 'e'.repeat(64)
  assert.throws(() => call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: alternateRevision, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.equal(audit.length, 1)
  assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).watch.operationId, op1)

  assert.throws(() => call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.throws(() => call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: 'f'.repeat(64), operationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.throws(() => call(make(), 'jobs.start', {
    deviceId: second.id, generation: 1, revision: current, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')

  const otherRead = call(make(otherAdmin), 'jobs.read', { deviceId: pc.id })
  assert.equal(otherRead.watch.canCancel, false)
  assert.throws(() => call(make(otherAdmin), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')

  const cancelled = call(make(), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.equal(cancelled.status, 'failed')
  assert.equal(cancelled.watch.state, 'cancelled')
  assert.equal(cancelled.watch.canCancel, false)
  assert.equal(cancelled.retryable, true)
  assert.equal(audit.at(-1)[0], 'jobs.cancel')
  assert.equal(audit.length, 2)

  const cancelReplay = call(make(), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.deepEqual(cancelReplay.watch, cancelled.watch)
  assert.equal(cancelReplay.status, 'failed')
  assert.equal(audit.length, 2)
})

test('a received report confirms the watch with fresh reported preflight evidence, never preview', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  registry.previewPreflight = () => {
    throw new Error('preflight preview must not be called')
  }

  const pending = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.preflight, null)
  assert.equal(pending.preflightFresh, false)

  t.mock.timers.setTime(start + 1_000)
  report(registry, 1, { preflight })

  const confirmed = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.watch.state, 'received')
  assert.equal(confirmed.watch.sequence, 1)
  assert.equal(confirmed.retryable, false)
  assert.equal(confirmed.preflightSource, 'report')
  assert.equal(confirmed.preflightFresh, true)
  assert.equal(confirmed.preflight.receivedAt, confirmed.watch.finishedAt)
  assert.deepEqual(
    { ...confirmed.preflight, receivedAt: undefined },
    { ...preflight, receivedAt: undefined },
  )
  assert.equal(audit.length, 1)

  assert.throws(() => call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: confirmed.revision,
    operationId: op2, parentOperationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
})

test('a later report without preflight keeps confirmed historical evidence intact', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const confirmedAt = start + 2_000
  const laterAt = start + 7_000

  const pending = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  assert.equal(pending.status, 'pending')
  assert.equal(pending.watch.operationId, op1)

  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  const confirmed = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.watch.sequence, 1)
  assert.equal(confirmed.watch.finishedAt, new Date(confirmedAt).toISOString())
  assert.equal(confirmed.preflight.receivedAt, confirmed.watch.finishedAt)
  assert.equal(confirmed.retryable, false)

  t.mock.timers.setTime(laterAt)
  report(registry, 2)
  const after = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(after.status, 'confirmed')
  assert.equal(after.retryable, false)
  assert.equal(after.watch.operationId, op1)
  assert.equal(after.watch.state, 'received')
  assert.equal(after.watch.sequence, 1)
  assert.equal(after.watch.finishedAt, confirmed.watch.finishedAt)
  assert.equal(after.preflightSource, 'report')
  assert.equal(after.preflightFresh, true)
  assert.equal(after.preflight.receivedAt, after.watch.finishedAt)
  assert.equal(after.preflight.receivedAt, new Date(confirmedAt).toISOString())
  assert.deepEqual(
    { ...after.preflight, receivedAt: undefined },
    { ...preflight, receivedAt: undefined },
  )
  assert.equal(after.asOf, new Date(laterAt).toISOString())
  assert.equal(audit.length, 1)
})

test('confirmed historical evidence survives no read until after a later report and cache loss', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const confirmedAt = start + 3_000
  const laterAt = start + 9_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  t.mock.timers.setTime(laterAt)
  report(registry, 2)
  db = resetCache(env, db)

  const after = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(after.status, 'confirmed')
  assert.equal(after.retryable, false)
  assert.equal(after.watch.operationId, op1)
  assert.equal(after.watch.state, 'received')
  assert.equal(after.watch.sequence, 1)
  assert.equal(after.watch.finishedAt, new Date(confirmedAt).toISOString())
  assert.equal(after.preflightSource, 'report')
  assert.equal(after.preflightFresh, true)
  assert.equal(after.preflight.receivedAt, after.watch.finishedAt)
  assert.deepEqual(
    { ...after.preflight, receivedAt: undefined },
    { ...preflight, receivedAt: undefined },
  )
  assert.equal(audit.length, 1)
})

test('a later preflight report never upgrades a watch that received without preflight', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const receivedAt = start + 4_000
  const laterAt = start + 11_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(receivedAt)
  report(registry, 1)
  const failed = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)
  assert.equal(failed.preflightFresh, false)
  assert.equal(failed.preflight, null)
  assert.equal(failed.preflightSource, null)
  assert.equal(failed.watch.sequence, 1)
  assert.equal(failed.watch.finishedAt, new Date(receivedAt).toISOString())

  t.mock.timers.setTime(laterAt)
  report(registry, 2, { preflight })
  const after = call(make(), 'jobs.read', { deviceId: pc.id })
  db = resetCache(env, db)
  const recovered = call(make(), 'jobs.read', { deviceId: pc.id })
  for (const snapshot of [after, recovered]) {
    assert.equal(snapshot.status, 'failed')
    assert.equal(snapshot.retryable, true)
    assert.equal(snapshot.watch.operationId, op1)
    assert.equal(snapshot.watch.state, 'received')
    assert.equal(snapshot.watch.sequence, 1)
    assert.equal(snapshot.watch.finishedAt, new Date(receivedAt).toISOString())
    assert.equal(snapshot.preflight, null)
    assert.equal(snapshot.preflightSource, null)
    assert.equal(snapshot.preflightFresh, false)
  }
  assert.equal(audit.length, 1)
})

test('a received report missing fresh preflight is failed and retryable', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(start + 1_000)
  report(registry, 1)

  const failed = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(failed.watch.state, 'received')
  assert.equal(failed.status, 'failed')
  assert.equal(failed.retryable, true)
  assert.equal(failed.preflightFresh, false)
  assert.equal(failed.preflight, null)
  assert.equal(failed.preflightSource, null)
  assert.notEqual(failed.watch.finishedAt, null)

  const retried = call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: failed.revision,
    operationId: op2, parentOperationId: op1,
  })
  assert.equal(retried.status, 'pending')
  assert.equal(retried.watch.operationId, op2)
  assert.equal(retried.watch.state, 'waiting')
  assert.equal(retried.retryable, false)
  assert.equal(retried.retryOf, op1)
  assert.equal(audit.at(-1)[0], 'jobs.retry')
})

test('stale editVersion rejects start and retry, audits safely, and accepts matching edits', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = (auditFn = (...args) => audit.push(args)) =>
    context({ registry, db, audit: auditFn })
  const current = revision(registry)
  const currentEdit = editVersion(registry)
  const staleEdit = currentEdit === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64)

  const attempts = [
    ['jobs.start', {
      deviceId: pc.id, generation: 1, revision: current, operationId: op1, editVersion: staleEdit,
    }],
    ['jobs.retry', {
      deviceId: pc.id, generation: 1, revision: current, operationId: op2, parentOperationId: op1,
      editVersion: staleEdit,
    }],
  ]
  for (const [action, payload] of attempts) {
    audit.length = 0
    assert.throws(() => call(make(), action, payload),
      error => error instanceof RequestError && error.status === 409 && error.code === 'stale-assignment')
    assert.equal(audit.length, 1)
    assert.equal(audit[0][0], action)
    assert.equal(audit[0][1], pc.id)
    assert.match(audit[0][2], new RegExp(payload.operationId))
    assert.match(audit[0][2], /stale-assignment/)
    assert.doesNotMatch(audit[0][2], /Admin|PC 1/)
  }

  assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).status, 'idle')

  const failingAudit = make(() => { throw new Error('audit unavailable') })
  assert.throws(() => call(failingAudit, 'jobs.start', attempts[0][1]),
    error => error instanceof RequestError && error.status === 409 && error.code === 'stale-assignment')

  if (typeof currentEdit === 'string' && /^[0-9a-f]{64}$/.test(currentEdit)) {
    audit.length = 0
    const started = call(make(), 'jobs.start', {
      deviceId: pc.id, generation: 1, revision: current, operationId: op1, editVersion: currentEdit,
    })
    assert.equal(started.status, 'pending')
    assert.equal(started.editVersion, currentEdit)
    assert.equal(audit.length, 1)
  }
})

test('expired watches retry with a linked new operation, strict rules, and scoped persistence', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = (currentDb = db, currentRegistry = registry) =>
    context({ registry: currentRegistry, db: currentDb, audit: (...args) => audit.push(args) })

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(start + 900_000)
  const expired = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(expired.status, 'failed')
  assert.equal(expired.watch.state, 'expired')
  assert.equal(expired.retryable, true)

  assert.throws(() => call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 2, revision: expired.revision,
    operationId: op2, parentOperationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
  assert.throws(() => call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: 'f'.repeat(64),
    operationId: op2, parentOperationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.throws(() => call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op2, parentOperationId: op3,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')

  const retried = call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op2, parentOperationId: op1,
  })
  assert.equal(retried.status, 'pending')
  assert.equal(retried.watch.operationId, op2)
  assert.equal(retried.retryOf, op1)
  assert.equal(audit.at(-1)[0], 'jobs.retry')
  assert.match(audit.at(-1)[2], new RegExp(`${op2}.*${op1}`))
  assert.equal(audit.length, 2)

  const replay = call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op2, parentOperationId: op1,
  })
  assert.deepEqual(replay.watch, retried.watch)
  assert.equal(replay.retryOf, op1)
  assert.equal(audit.length, 2)

  const alternateRevision = expired.revision === 'e'.repeat(64) ? 'd'.repeat(64) : 'e'.repeat(64)
  assert.throws(() => call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: alternateRevision,
    operationId: op2, parentOperationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.equal(audit.length, 2)

  assert.throws(() => call(make(), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op3, parentOperationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')

  // Reopen the console database: the retry link is persisted and scoped.
  db.close()
  db = env.openConsole()
  const persisted = call(make(db), 'jobs.read', { deviceId: pc.id })
  assert.equal(persisted.status, 'pending')
  assert.equal(persisted.retryOf, op1)

  t.mock.timers.setTime(start + 901_000)
  report(registry, 1, { preflight })
  const confirmed = call(make(db), 'jobs.read', { deviceId: pc.id })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.watch.operationId, op2)
  assert.equal(confirmed.retryOf, op1)
  assert.equal(confirmed.preflightFresh, true)

  const oldRevision = revision(registry)
  const replaced = env.openRegistry({ ...pc, generation: 2, fingerprint: 'c'.repeat(64) })
  const next = call(make(db, replaced), 'jobs.read', { deviceId: pc.id })
  assert.equal(next.generation, 2)
  assert.equal(next.status, 'idle')
  assert.equal(next.watch, null)
  assert.equal(next.retryOf, null)
  assert.throws(() => call(make(db, replaced), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: next.revision,
    operationId: op3, parentOperationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
  assert.throws(() => call(make(db, replaced), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: next.revision, operationId: op3,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
  assert.throws(() => call(make(db, replaced), 'jobs.start', {
    deviceId: pc.id, generation: 2, revision: oldRevision, operationId: op3,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.throws(() => call(make(db, replaced), 'jobs.start', {
    deviceId: pc.id, generation: 2, revision: next.revision, operationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')

  const fresh = call(make(db, replaced), 'jobs.start', {
    deviceId: pc.id, generation: 2, revision: next.revision, operationId: op5,
  })
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.retryOf, null)
  assert.equal(fresh.watch.operationId, op5)
})

test('moving a device to another site hides the previous console job scope', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = (currentRegistry) =>
    context({ registry: currentRegistry, db, audit: (...args) => audit.push(args) })

  call(make(registry), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  const moved = env.openRegistry({ ...pc, site: 's2' })
  const snapshot = call(make(moved), 'jobs.read', { deviceId: pc.id })
  assert.equal(snapshot.status, 'idle')
  assert.equal(snapshot.retryOf, null)
  const fresh = call(make(moved), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(moved), operationId: op4,
  })
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.retryOf, null)
  assert.throws(() => call(make(moved), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(moved), operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
})

test('durable receipts reconcile a lost console cache without duplicate audits', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = (member = admin, currentDb = db, auditFn = (...args) => audit.push(args)) =>
    context({ registry, db: currentDb, member, audit: auditFn })
  const current = revision(registry)
  const alternateRevision = current === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64)

  const started = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.equal(started.status, 'pending')
  assert.equal(audit.length, 1)

  db = resetCache(env, db)
  const pending = call(make(admin, db), 'jobs.read', { deviceId: pc.id })
  assert.equal(pending.watch.operationId, op1)
  assert.equal(pending.retryOf, null)
  const startReplay = call(make(admin, db), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.deepEqual(startReplay.watch, started.watch)
  assert.equal(audit.length, 1)

  db = resetCache(env, db)
  assert.throws(() => call(make(admin, db), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: alternateRevision, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.equal(audit.length, 1)

  t.mock.timers.setTime(start + 900_000)
  const expired = call(make(admin, db), 'jobs.read', { deviceId: pc.id })
  assert.equal(expired.status, 'failed')
  assert.equal(expired.watch.state, 'expired')
  const retried = call(make(admin, db), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op2, parentOperationId: op1,
  })
  assert.equal(retried.status, 'pending')
  assert.equal(retried.retryOf, op1)
  assert.equal(audit.length, 2)

  db = resetCache(env, db)
  const recovered = call(make(admin, db), 'jobs.read', { deviceId: pc.id })
  assert.equal(recovered.watch.operationId, op2)
  assert.equal(recovered.status, 'pending')
  assert.equal(recovered.retryOf, op1)
  const otherRecovered = call(make(otherAdmin, db), 'jobs.read', { deviceId: pc.id })
  assert.equal(otherRecovered.watch.operationId, op2)
  assert.equal(otherRecovered.retryOf, null)

  const noAudit = () => { throw new Error('receipt replay must not audit again') }
  const retryReplay = call(make(admin, db, noAudit), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op2, parentOperationId: op1,
  })
  assert.deepEqual(retryReplay.watch, retried.watch)
  assert.equal(retryReplay.retryOf, op1)
  assert.equal(audit.length, 2)
})

test('durable receipts do not reconcile a switched generation after cache loss', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = (currentRegistry, currentDb = db) =>
    context({ registry: currentRegistry, db: currentDb, audit: (...args) => audit.push(args) })

  call(make(registry), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(start + 900_000)
  const expired = call(make(registry), 'jobs.read', { deviceId: pc.id })
  assert.equal(expired.status, 'failed')
  const retried = call(make(registry), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: expired.revision,
    operationId: op2, parentOperationId: op1,
  })
  assert.equal(retried.retryOf, op1)
  assert.equal(audit.length, 2)

  db = resetCache(env, db)
  registry = env.openRegistry({ ...pc, generation: 2, fingerprint: 'c'.repeat(64) })
  const next = call(make(registry, db), 'jobs.read', { deviceId: pc.id })
  assert.equal(next.generation, 2)
  assert.equal(next.status, 'idle')
  assert.equal(next.retryOf, null)
  assert.throws(() => call(make(registry, db), 'jobs.start', {
    deviceId: pc.id, generation: 2, revision: next.revision, operationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.throws(() => call(make(registry, db), 'jobs.retry', {
    deviceId: pc.id, generation: 1, revision: next.revision,
    operationId: op3, parentOperationId: op2,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
  assert.equal(audit.length, 2)

  const fresh = call(make(registry, db), 'jobs.start', {
    deviceId: pc.id, generation: 2, revision: next.revision, operationId: op5,
  })
  assert.equal(fresh.status, 'pending')
  assert.equal(fresh.watch.operationId, op5)
  assert.equal(fresh.retryOf, null)
  assert.equal(audit.length, 3)
})

test('durable receipt replay enforces requested editVersion and revision', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = currentDb =>
    context({ registry, db: currentDb, audit: (...args) => audit.push(args) })
  const current = revision(registry)
  const currentEdit = editVersion(registry)
  if (!(typeof currentEdit === 'string' && /^[0-9a-f]{64}$/.test(currentEdit))) return
  const staleEdit = currentEdit === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64)

  const started = call(make(db), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1, editVersion: currentEdit,
  })
  assert.equal(started.status, 'pending')
  assert.equal(audit.length, 1)

  db = resetCache(env, db)
  assert.throws(() => call(make(db), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1, editVersion: staleEdit,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-assignment')
  assert.equal(audit.length, 2)
  assert.equal(audit.at(-1)[0], 'jobs.start')
  assert.match(audit.at(-1)[2], /stale-assignment/)

  const replay = call(make(db), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1, editVersion: currentEdit,
  })
  assert.deepEqual(replay.watch, started.watch)
  assert.equal(audit.length, 2)
})

test('durable cancel receipts replay without cache, duplicate audits, or unauthorized actors', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = (member = admin, currentDb = db, auditFn = (...args) => audit.push(args), currentRegistry = registry) =>
    context({ registry: currentRegistry, db: currentDb, member, audit: auditFn })
  const current = revision(registry)
  const alternateRevision = current === 'f'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64)

  const started = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.equal(started.status, 'pending')
  assert.equal(audit.length, 1)

  const cancelled = call(make(), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.equal(cancelled.status, 'failed')
  assert.equal(cancelled.watch.state, 'cancelled')
  assert.equal(audit.length, 2)

  db = resetCache(env, db)
  const noAudit = () => { throw new Error('cancel receipt replay must not audit again') }
  const replay = call(make(admin, db, noAudit), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  })
  assert.deepEqual(replay.watch, cancelled.watch)
  assert.equal(replay.status, 'failed')
  assert.equal(audit.length, 2)

  assert.throws(() => call(make(admin, db), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: alternateRevision, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.equal(audit.length, 2)

  assert.throws(() => call(make(otherAdmin, db), 'jobs.cancel', {
    deviceId: pc.id, generation: 1, revision: current, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.equal(audit.length, 2)

  assert.throws(() => call(make(admin, db), 'jobs.cancel', {
    deviceId: pc.id, generation: 2, revision: current, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
  assert.equal(audit.length, 2)

  registry = env.openRegistry({ ...pc, generation: 2, fingerprint: 'c'.repeat(64) })
  const next = revision(registry)
  assert.throws(() => call(make(admin, db, (...args) => audit.push(args), registry), 'jobs.cancel', {
    deviceId: pc.id, generation: 2, revision: next, operationId: op1,
  }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-watch')
  assert.equal(audit.length, 2)
})

test('pre-upgrade received evidence stays confirmed after snapshot loss and history pruning', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const confirmedAt = start + 1_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  registry.close()
  const raw = new DatabaseSync(env.registryDb)
  try {
    raw.exec('DELETE FROM report_watch_evidence')
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM report_watch_evidence').get().count, 0)
  } finally {
    raw.close()
  }
  registry = env.openRegistry()
  for (let sequence = 2; sequence <= 24; sequence += 1) {
    t.mock.timers.setTime(confirmedAt + (sequence - 1) * 1_000)
    report(registry, sequence)
  }
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 0)

  const after = call(make(), 'jobs.read', { deviceId: pc.id })
  assertConfirmedReportEvidence(after, confirmedAt)
  assert.equal(audit.length, 1)
})

test('pre-upgrade received evidence stays confirmed after in-process snapshot loss and history pruning', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const confirmedAt = start + 1_000
  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  const raw = new DatabaseSync(env.registryDb)
  try {
    raw.exec('DELETE FROM report_watch_evidence')
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM report_watch_evidence').get().count, 0)
    assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 1)
  } finally { raw.close() }
  for (let sequence = 2; sequence <= 23; sequence += 1) {
    t.mock.timers.setTime(confirmedAt + (sequence - 1) * 1_000)
    report(registry, sequence)
  }
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 0)
  assertConfirmedReportEvidence(call(make(), 'jobs.read', { deviceId: pc.id }), confirmedAt)
  assert.equal(audit.length, 1)
})

test('migration preserves original oldest matching evidence before a restored terminal report prunes it', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const confirmedAt = start + 1_000
  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  for (let sequence = 2; sequence <= 20; sequence += 1) {
    t.mock.timers.setTime(confirmedAt + (sequence - 1) * 1_000)
    report(registry, sequence)
  }
  registry.close()
  const raw = new DatabaseSync(env.registryDb)
  t.after(() => { try { raw.close() } catch { /* already closed */ } })
  raw.exec('DELETE FROM report_watch_evidence')
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 1)
  const last = raw.prepare('SELECT sequence, received_at FROM installation WHERE id = ?').get(pc.id)
  const next = last.sequence + 1
  raw.prepare('UPDATE installation SET sequence = ?, received_at = ? WHERE id = ?')
    .run(next, new Date(Date.parse(last.received_at) + 1_000).toISOString(), pc.id)
  registry = env.openRegistry()
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 0)
  assert.equal(raw.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = ?').get(next).count, 1)
  assertConfirmedReportEvidence(call(make(), 'jobs.read', { deviceId: pc.id }), confirmedAt)
  assert.equal(audit.length, 1)
})

test('a failed evidence clear for a new watch returns 503 and preserves prior values', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  const confirmedAt = start + 1_000
  const nextAt = start + 5_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).status, 'confirmed')

  t.mock.timers.setTime(nextAt)
  const before = { registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }
  for (const action of ['SELECT RAISE(IGNORE)', "SELECT RAISE(ABORT,'qa evidence abort')"]) {
    inspect.exec(`
      CREATE TRIGGER ignore_evidence_delete BEFORE DELETE ON report_watch_evidence
      BEGIN ${action}; END;
    `)
    try {
      assert.throws(() => call(make(), 'jobs.start', {
        deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
      }), error => error.status === 503 && error.code === 'unavailable')
      assert.deepEqual({ registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }, before)
    } finally {
      inspect.exec('DROP TRIGGER ignore_evidence_delete')
    }
  }

  const restarted = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
  })
  assert.equal(restarted.watch.operationId, op2)
  assert.equal(restarted.watch.state, 'waiting')
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_watch_evidence').get().count, 0)
})

test('an extra audit change while saving evidence returns 503 and preserves prior values', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  const firstAt = start + 1_000
  const nextAt = start + 6_000
  const receiptAt = start + 8_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(firstAt)
  report(registry, 1, { preflight })
  assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).status, 'confirmed')

  t.mock.timers.setTime(nextAt)
  assert.equal(call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
  }).watch.state, 'waiting')

  t.mock.timers.setTime(receiptAt)
  const before = { registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }
  inspect.exec(`
    CREATE TRIGGER extra_evidence_audit AFTER INSERT ON report_watch_evidence
    BEGIN
      INSERT INTO report_watch_audit
        (id, generation, binding, operation_id, actor, state, recorded_at, sequence)
      VALUES
        (NEW.id, NEW.generation, NEW.binding, NEW.operation_id, 'unexpected', 'received',
         NEW.finished_at, NEW.sequence);
    END;
  `)
  try {
    assert.throws(() => report(registry, 2, { preflight }),
      error => error.status === 503 && error.code === 'unavailable')
    assert.deepEqual({ registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }, before)
    assert.equal(inspect.prepare('SELECT state FROM report_watch WHERE operation_id = ?').get(op2).state, 'waiting')
    assert.equal(inspect.prepare('SELECT sequence FROM installation WHERE id = ?').get(pc.id).sequence, 1)
  } finally {
    inspect.exec('DROP TRIGGER extra_evidence_audit')
  }

  t.mock.timers.setTime(receiptAt + 1_000)
  report(registry, 2, { preflight })
  const confirmed = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(confirmed.status, 'confirmed')
  assert.equal(confirmed.watch.operationId, op2)
  assert.equal(confirmed.watch.sequence, 2)
  assert.equal(confirmed.preflightSource, 'report')
  assert.equal(confirmed.preflightFresh, true)
})

test('reopening the registry keeps a restarted pending watch and cleared evidence isolated', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  const confirmedAt = start + 1_000
  const restartedAt = start + 5_000
  const reopenedAt = start + 6_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).status, 'confirmed')
  const binding = inspect.prepare('SELECT binding FROM report_watch_evidence LIMIT 1').get().binding
  const evidenceCount = inspect.prepare(
    'SELECT COUNT(*) AS count FROM report_watch_evidence WHERE binding = ?',
  )

  t.mock.timers.setTime(restartedAt)
  const restarted = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
  })
  assert.equal(restarted.status, 'pending')
  assert.equal(restarted.watch.operationId, op2)
  assert.equal(restarted.watch.state, 'waiting')
  assert.equal(evidenceCount.get(binding).count, 0)

  registry.close()
  registry = env.openRegistry()
  t.mock.timers.setTime(reopenedAt)

  const after = call(make(), 'jobs.read', { deviceId: pc.id })
  assert.equal(after.status, 'pending')
  assert.equal(after.watch.operationId, op2)
  assert.equal(after.watch.state, 'waiting')
  assert.equal(after.preflight, null)
  assert.equal(after.preflightFresh, false)
  assert.equal(evidenceCount.get(binding).count, 0)
})

test('restart restores matching received evidence despite a stale same-binding row before history pruning', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  const db = env.openConsole()
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  const seeded = seedReceivedWatchWithStaleEvidence(t, { registry, db, inspect })
  const historyHas = sequence =>
    inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = ?').get(sequence).count
  assert.equal(historyHas(2), 1)

  registry.close()
  registry = env.openRegistry()
  seeded.setRegistry(registry)
  const restored = inspect.prepare(
    'SELECT sequence, finished_at FROM report_watch_evidence WHERE operation_id = ?',
  ).all(op2)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].sequence, 2)
  assert.equal(restored[0].finished_at, new Date(seeded.currentAt).toISOString())

  for (let sequence = 3; sequence <= 24; sequence += 1) {
    t.mock.timers.setTime(seeded.currentAt + (sequence - 2) * 1_000)
    report(registry, sequence)
  }
  assert.equal(historyHas(2), 0)
  assertReceivedPreflight(call(seeded.make(), 'jobs.read', { deviceId: pc.id }), {
    operationId: op2, sequence: 2, at: seeded.currentAt, expected: seeded.currentPreflight,
  })
  assert.equal(seeded.audit.length, 2)
})

test('report ingestion restores matching received evidence despite a stale same-binding row before history pruning', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  const seeded = seedReceivedWatchWithStaleEvidence(t, { registry, db, inspect })
  const historyHas = sequence =>
    inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = ?').get(sequence).count
  assert.equal(historyHas(2), 1)

  for (let sequence = 3; sequence <= 24; sequence += 1) {
    t.mock.timers.setTime(seeded.currentAt + (sequence - 2) * 1_000)
    report(registry, sequence)
  }
  assert.equal(historyHas(2), 0)
  const restored = inspect.prepare(
    'SELECT sequence, finished_at FROM report_watch_evidence WHERE operation_id = ?',
  ).all(op2)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].sequence, 2)
  assert.equal(restored[0].finished_at, new Date(seeded.currentAt).toISOString())
  assertReceivedPreflight(call(seeded.make(), 'jobs.read', { deviceId: pc.id }), {
    operationId: op2, sequence: 2, at: seeded.currentAt, expected: seeded.currentPreflight,
  })
  assert.equal(seeded.audit.length, 2)
})

test('RAISE(ROLLBACK) on evidence delete returns 503 unavailable and preserves state', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(start + 1_000)
  report(registry, 1, { preflight })
  assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).status, 'confirmed')
  const before = { registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }
  inspect.exec(`
    CREATE TRIGGER rollback_evidence_delete BEFORE DELETE ON report_watch_evidence
    BEGIN SELECT RAISE(ROLLBACK, 'qa evidence delete rollback'); END;
  `)
  try {
    assert.throws(() => call(make(), 'jobs.start', {
      deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
    }), error => assertUnavailable(error))
    assert.deepEqual({ registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }, before)
    assert.equal(call(make(), 'jobs.read', { deviceId: pc.id }).status, 'confirmed')
  } finally {
    inspect.exec('DROP TRIGGER rollback_evidence_delete')
  }

  const restarted = call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op2,
  })
  assert.equal(restarted.watch.operationId, op2)
  assert.equal(restarted.watch.state, 'waiting')
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_watch_evidence').get().count, 0)
})

test('RAISE(ROLLBACK) on evidence insert returns 503 unavailable and preserves state', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  const before = { registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }
  inspect.exec(`
    CREATE TRIGGER rollback_evidence_insert BEFORE INSERT ON report_watch_evidence
    BEGIN SELECT RAISE(ROLLBACK, 'qa evidence insert rollback'); END;
  `)
  const receiptAt = start + 1_000
  try {
    t.mock.timers.setTime(receiptAt)
    assert.throws(() => report(registry, 1, { preflight }),
      error => error instanceof Error && error.status === 503 && error.code === 'unavailable')
    assert.deepEqual({ registry: snapshotSqlite(inspect), console: snapshotSqlite(db) }, before)
    assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_watch_evidence').get().count, 0)
    assert.equal(inspect.prepare('SELECT state FROM report_watch WHERE operation_id = ?').get(op1).state, 'waiting')
  } finally {
    inspect.exec('DROP TRIGGER rollback_evidence_insert')
  }

  t.mock.timers.setTime(receiptAt + 1_000)
  report(registry, 1, { preflight })
  const confirmed = call(make(), 'jobs.read', { deviceId: pc.id })
  assertReceivedPreflight(confirmed, { operationId: op1, sequence: 1, at: receiptAt + 1_000 })
  assert.equal(audit.length, 1)
})

test('reconcileReports on existing watch tables restores missing evidence before pruning history', t => {
  const env = setup(t)
  let registry = env.openRegistry()
  const db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const confirmedAt = start + 1_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(confirmedAt)
  report(registry, 1, { preflight })
  for (let sequence = 2; sequence <= 20; sequence += 1) {
    t.mock.timers.setTime(confirmedAt + (sequence - 1) * 1_000)
    report(registry, sequence)
  }
  registry.close()

  const inspect = new DatabaseSync(env.registryDb)
  t.after(() => { try { inspect.close() } catch { /* already closed */ } })
  const watchTables = inspect.prepare(`
    SELECT COUNT(*) AS count FROM sqlite_master
    WHERE type = 'table' AND name IN ('report_watch', 'report_watch_evidence')
  `).get().count
  assert.equal(watchTables, 2)
  inspect.exec('DELETE FROM report_watch_evidence')
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_watch_evidence').get().count, 0)
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 1)
  const last = inspect.prepare('SELECT sequence, received_at FROM installation WHERE id = ?').get(pc.id)
  const next = last.sequence + 1
  inspect.prepare('UPDATE installation SET sequence = ?, received_at = ? WHERE id = ?')
    .run(next, new Date(Date.parse(last.received_at) + 1_000).toISOString(), pc.id)

  reconcileReports(inspect)
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = 1').get().count, 0)
  assert.equal(inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = ?').get(next).count, 1)
  const restored = inspect.prepare(
    'SELECT sequence, finished_at FROM report_watch_evidence WHERE operation_id = ?',
  ).all(op1)
  assert.equal(restored.length, 1)
  assert.equal(restored[0].sequence, 1)
  assert.equal(restored[0].finished_at, new Date(confirmedAt).toISOString())

  registry = env.openRegistry()
  assertConfirmedReportEvidence(call(make(), 'jobs.read', { deviceId: pc.id }), confirmedAt)
  assert.equal(audit.length, 1)
})

test('legacy reportWatch without watchEvidence does not confirm from a same-millisecond later sequence', t => {
  const env = setup(t)
  const registry = env.openRegistry()
  let db = env.openConsole()
  const audit = []
  const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
  const originalReportWatch = registry.reportWatch
  assert.equal(typeof originalReportWatch, 'function')
  let stripped = false
  registry.reportWatch = (...args) => {
    const result = originalReportWatch.apply(registry, args)
    if (!result || typeof result !== 'object' || !('watchEvidence' in result)) return result
    const legacy = { ...result }
    delete legacy.watchEvidence
    stripped = true
    return legacy
  }
  const receivedAt = start + 4_000

  call(make(), 'jobs.start', {
    deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
  })
  t.mock.timers.setTime(receivedAt)
  report(registry, 1)
  assertReceivedWithoutPreflight(call(make(), 'jobs.read', { deviceId: pc.id }), {
    operationId: op1, sequence: 1, at: receivedAt,
  })

  report(registry, 2, { preflight })
  const after = call(make(), 'jobs.read', { deviceId: pc.id })
  db = resetCache(env, db)
  const recovered = call(make(), 'jobs.read', { deviceId: pc.id })
  for (const snapshot of [after, recovered]) {
    assertReceivedWithoutPreflight(snapshot, { operationId: op1, sequence: 1, at: receivedAt })
  }
  assert.equal(stripped, true)
  assert.equal(audit.length, 1)
})

test('read before restart recovers original report evidence after a later report and a missing snapshot', async t => {
  for (const [name, laterOffset] of [
    ['same-millisecond later report', 0],
    ['later report at a different time', 4_000],
  ]) {
    await t.test(name, t => {
      const env = setup(t)
      const registry = env.openRegistry()
      const db = env.openConsole()
      const audit = []
      const make = () => context({ registry, db, audit: (...args) => audit.push(args) })
      const inspect = new DatabaseSync(env.registryDb)
      t.after(() => { try { inspect.close() } catch { /* already closed */ } })
      const originalAt = start + 1_000
      const laterAt = originalAt + laterOffset

      call(make(), 'jobs.start', {
        deviceId: pc.id, generation: 1, revision: revision(registry), operationId: op1,
      })
      t.mock.timers.setTime(originalAt)
      report(registry, 1, { preflight })
      t.mock.timers.setTime(laterAt)
      report(registry, 2)

      const historyHas = sequence =>
        inspect.prepare('SELECT COUNT(*) AS count FROM report_history WHERE sequence = ?').get(sequence).count
      assert.equal(historyHas(1), 1)
      assert.equal(historyHas(2), 1)
      assert.equal(inspect.prepare('SELECT sequence FROM installation WHERE id = ?').get(pc.id).sequence, 2)
      assert.equal(inspect.prepare('SELECT state FROM report_watch WHERE operation_id = ?').get(op1).state, 'received')
      const historyBefore = inspect.prepare('SELECT * FROM report_history WHERE sequence = 1').all()
      assert.equal(historyBefore.length, 1)
      assert.equal(historyBefore[0].sequence, 1)

      const seq1Evidence = inspect.prepare(
        'SELECT * FROM report_watch_evidence WHERE operation_id = ? AND sequence = 1',
      ).all(op1)
      assert.equal(seq1Evidence.length > 0, true)
      const otherEvidenceBefore = inspect.prepare(
        'SELECT * FROM report_watch_evidence WHERE operation_id != ? OR sequence != 1',
      ).all(op1)
      const removed = inspect.prepare(
        'DELETE FROM report_watch_evidence WHERE operation_id = ? AND sequence = 1',
      ).run(op1)
      assert.equal(Number(removed.changes), seq1Evidence.length)
      assert.equal(inspect.prepare(
        'SELECT COUNT(*) AS count FROM report_watch_evidence WHERE operation_id = ? AND sequence = 1',
      ).get(op1).count, 0)
      assert.deepEqual(inspect.prepare(
        'SELECT * FROM report_watch_evidence WHERE operation_id != ? OR sequence != 1',
      ).all(op1), otherEvidenceBefore)
      assert.deepEqual(inspect.prepare('SELECT * FROM report_history WHERE sequence = 1').all(), historyBefore)

      const after = call(make(), 'jobs.read', { deviceId: pc.id })
      assertConfirmedReportEvidence(after, originalAt)
      assert.equal(audit.length, 1)

      assert.throws(() => call(make(), 'jobs.retry', {
        deviceId: pc.id, generation: 1, revision: after.revision,
        operationId: op2, parentOperationId: op1,
      }), error => error instanceof RequestError && error.status === 409 && error.code === 'stale-job')
    })
  }
})
