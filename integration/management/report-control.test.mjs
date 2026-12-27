import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'v', sites: ['s1'] }
const pc = { id: 'pc1', name: 'PC 1', site: 's1', generation: 1, fingerprint: 'a'.repeat(64) }
const moved = { ...pc, site: 's2' }
const replaced = { ...moved, generation: 2, fingerprint: 'b'.repeat(64) }
const forbidden = { status: 403, code: 'forbidden' }
const stale = { status: 409, code: 'stale-control' }
const missing = { status: 404, code: 'not-found' }

function setup(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-report-control-'))
  const db = join(dir, 'registry.db')
  const registries = []
  t.after(() => {
    for (const registry of registries.reverse()) registry.close()
    rmSync(dir, { recursive: true, force: true })
  })
  return {
    db,
    open(device = pc) {
      const registry = createRegistry({
        db,
        organization: { id: 'org', label: 'Organization' },
        sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
        devices: device ? [device] : [],
        members: [admin, viewer],
      })
      registries.push(registry)
      return registry
    },
  }
}

const detail = (registry, member = admin) => registry.detail(member, pc.id).device
const control = registry => detail(registry).reportControl
const change = (registry, action, revision = control(registry).revision) =>
  registry.controlReport(admin, pc.id, { action, revision })
const report = (registry, device, sequence, evidence = {}) => registry.report(device.fingerprint, {
  id: device.id, generation: device.generation, sequence, os: 'windows', version: '1.0.0', ...evidence,
})

test('suspension freezes accepted report data and projections expose control only to admins', t => {
  const registry = setup(t).open()
  const frontendBuild = { profile: 'full', terminal: true, clipboard: true }
  report(registry, pc, 2, { frontendBuild })
  const before = detail(registry, viewer)
  const initial = control(registry)
  assert.match(initial.revision, /^[a-f0-9]{64}$/)
  assert.deepEqual(initial, { id: pc.id, generation: 1, suspended: false, revision: initial.revision, events: [] })
  assert.equal(Object.hasOwn(before, 'reportControl'), false)
  assert.equal(Object.hasOwn(before, 'reportSuspended'), false)

  const suspended = change(registry, 'suspend', initial.revision)
  assert.equal(suspended.suspended, true)
  assert.notEqual(suspended.revision, initial.revision)
  assert.equal(suspended.events.length, 1)
  const [{ recordedAt }] = suspended.events
  assert.deepEqual(suspended.events, [{ action: 'suspend', actor: admin.id, recordedAt }])
  assert.equal(new Date(recordedAt).toISOString(), recordedAt)
  assert.deepEqual(control(registry), suspended)
  assert.throws(() => report(registry, pc, 2), forbidden)
  assert.throws(() => report(registry, pc, 3, { frontendBuild: { ...frontendBuild, terminal: false } }), forbidden)
  assert.deepEqual(detail(registry, viewer), { ...before, reportSuspended: true })
  for (const member of [admin, viewer]) {
    const [row] = registry.list(member, new URLSearchParams()).items
    assert.equal(row.reportSuspended, true)
    assert.equal(row.lastReportAt, before.lastReportAt)
    assert.equal(row.reportState, before.reportState)
    assert.equal(Object.hasOwn(row, 'reportControl'), false)
  }

  assert.throws(() => change(registry, 'suspend', suspended.revision), stale)
  const resumed = change(registry, 'resume', suspended.revision)
  assert.equal(resumed.suspended, false)
  assert.deepEqual(resumed.events.map(event => event.action), ['resume', 'suspend'])
  assert.equal(Object.hasOwn(detail(registry), 'reportSuspended'), false)
  assert.throws(() => report(registry, pc, 2), { status: 409, code: 'invalid-sequence' })
  assert.deepEqual(report(registry, pc, 3), { accepted: true })
})

test('control validates membership, current target and the exact request body', t => {
  const registry = setup(t).open()
  const initial = control(registry)
  const body = { action: 'suspend', revision: initial.revision }
  assert.throws(() => registry.controlReport(null, pc.id, body), { status: 401, code: 'unauthenticated' })
  assert.throws(() => registry.controlReport({ ...admin, subject: 'other' }, pc.id, body),
    { status: 403, code: 'no-membership' })
  assert.throws(() => registry.controlReport({ ...viewer, role: 'admin' }, pc.id, body), forbidden)
  assert.throws(() => registry.controlReport(admin, 'unknown', body), missing)
  for (const input of [null, [], { ...body, actor: 'other' }, { ...body, id: pc.id },
    { action: 'pause', revision: body.revision }, { action: 'suspend' }, { ...body, revision: 'A'.repeat(64) }]) {
    assert.throws(() => registry.controlReport(admin, pc.id, input), { status: 400, code: 'invalid-control' })
  }
  assert.deepEqual(control(registry), initial)
})

test('restart and movement preserve suspension while replacement and reactivation start clear', t => {
  const { db, open } = setup(t)
  const original = open()
  report(original, pc, 4)
  const suspended = change(original, 'suspend')
  const restarted = open()
  assert.throws(() => change(restarted, 'resume', suspended.revision), stale)
  assert.deepEqual(control(restarted).events, suspended.events)
  assert.throws(() => report(restarted, pc, 5), forbidden)

  const destination = open(moved)
  const afterMove = control(destination)
  assert.equal(afterMove.suspended, true)
  assert.deepEqual(afterMove.events, [])
  assert.throws(() => change(destination, 'resume', suspended.revision), stale)
  assert.throws(() => change(restarted, 'resume', afterMove.revision), missing)
  assert.throws(() => report(restarted, pc, 5), forbidden)
  change(destination, 'resume', afterMove.revision)
  assert.throws(() => report(restarted, pc, 5), forbidden)
  assert.deepEqual(report(destination, moved, 5), { accepted: true })
  const lastAtDestination = change(destination, 'suspend')

  const replacement = open(replaced)
  assert.equal(control(replacement).suspended, false)
  assert.deepEqual(control(replacement).events, [])
  assert.throws(() => change(replacement, 'resume', lastAtDestination.revision), stale)
  assert.throws(() => report(destination, replaced, 1), forbidden)
  const beforeRetirement = change(replacement, 'suspend')

  const retired = open(null)
  assert.throws(() => change(retired, 'resume', beforeRetirement.revision), missing)
  assert.throws(() => change(replacement, 'resume', beforeRetirement.revision), missing)
  const reactivated = open({ ...replaced, generation: 3, fingerprint: 'c'.repeat(64) })
  assert.equal(control(reactivated).suspended, false)
  assert.deepEqual(control(reactivated).events, [])
  assert.throws(() => change(reactivated, 'suspend', beforeRetirement.revision), stale)

  const inspect = new DatabaseSync(db)
  try {
    assert.equal(inspect.prepare('SELECT count(*) AS total FROM report_control_event').get().total, 4)
  } finally {
    inspect.close()
  }
})

test('competing connections reject outdated revisions and return only the newest 20 transitions', t => {
  const { open } = setup(t)
  const first = open()
  const second = open()
  const losingRevision = control(second).revision
  let latest = change(first, 'suspend')
  assert.throws(() => change(second, 'resume', losingRevision), stale)
  for (let index = 0; index < 20; index++) {
    const registry = index % 2 === 0 ? second : first
    latest = change(registry, latest.suspended ? 'resume' : 'suspend')
  }
  assert.equal(latest.events.length, 20)
  assert.deepEqual(latest.events.map(event => event.action),
    Array.from({ length: 20 }, (_, index) => index % 2 === 0 ? 'suspend' : 'resume'))
  assert.deepEqual(control(first).events, latest.events)
})

test('an audit write failure rolls back the state and leaves the revision usable', t => {
  const { db, open } = setup(t)
  const registry = open()
  const initial = control(registry)
  const writer = new DatabaseSync(db)
  try {
    writer.exec(`
      CREATE TRIGGER fail_control_audit BEFORE INSERT ON report_control_event
      BEGIN SELECT RAISE(ABORT, 'audit rejected'); END;
    `)
    assert.throws(() => change(registry, 'suspend', initial.revision), /audit rejected/)
    assert.deepEqual(control(registry), initial)
    assert.deepEqual(report(registry, pc, 1), { accepted: true })
    writer.exec('DROP TRIGGER fail_control_audit')
    assert.equal(change(registry, 'suspend', initial.revision).suspended, true)
  } finally {
    writer.close()
  }
})
