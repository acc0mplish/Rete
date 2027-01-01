import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'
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
