import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const admin = { id: 'admin', label: 'Admin', role: 'admin', issuer: 'issuer', subject: 'a', sites: [] }
const other = { ...admin, id: 'other', subject: 'b' }
const viewer = { ...admin, id: 'viewer', subject: 'v', role: 'viewer', sites: ['s1'] }
const devices = ['reporting', 'paused', 'unchanged'].map((id, index) => ({
  id, name: id, site: 's1', generation: 1, fingerprint: String(index + 1).repeat(64),
}))
const [reporting, paused, unchanged] = devices
const epoch = Date.parse('2026-05-01T12:00:00.000Z')
const iso = offset => new Date(epoch + offset).toISOString()

test('rechecking the same batch refreshes report evidence and audits reads without creating work', t => {
  t.mock.timers.enable({ apis: ['Date'], now: epoch })
  const directory = mkdtempSync(join(tmpdir(), 'rete-batch-recheck-'))
  const db = join(directory, 'registry.sqlite')
  let registry, inspect
  t.after(() => {
    registry?.close()
    inspect?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  const open = selected => createRegistry({
    db, devices: selected, members: [admin, other, viewer],
    organization: { id: 'org', label: 'Fleet' }, sites: [{ id: 's1', label: 'Seoul' }],
  })
  registry = open(devices)
  inspect = new DatabaseSync(db)
  const rows = table => inspect.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all()
  const work = () => ['report_watch_batch', 'report_watch_batch_target', 'report_watch', 'report_watch_audit'].map(rows)
  const audit = () => ['report_watch_batch_audit', 'report_watch_device_audit'].map(rows)

  const operationId = '00000000-0000-4000-8000-000000000128'
  const targets = [paused, unchanged, reporting]
  const batch = registry.startWatchBatch(admin, {
    operationId, targets: targets.map(({ id }) => ({
      id, editVersion: registry.detail(admin, id).device.editVersion,
    })),
  })
  const read = (member = admin) => registry.watchBatch(member, operationId, false, true)

  const firstReadAt = 900_001
  const recheckAt = firstReadAt + 1
  t.mock.timers.setTime(epoch + firstReadAt)
  const before = read()
  assert.deepEqual(before, {
    ...batch,
    asOf: iso(firstReadAt),
    items: batch.items.map(item => ({ ...item, state: 'expired', finishedAt: iso(900_000) })),
    followUp: targets.map(({ id }) => ({
      id, status: 'never-reported', lastReportAt: null, lastSequence: null,
    })),
  })
  const originalWork = work()

  t.mock.timers.setTime(epoch + recheckAt)
  assert.deepEqual(registry.report(reporting.fingerprint, {
    id: reporting.id, generation: reporting.generation, sequence: 1, os: 'linux', version: '1.0.0',
  }), { accepted: true })
  const { revision } = registry.detail(admin, paused.id).device.reportControl
  registry.controlReport(admin, paused.id, { action: 'suspend', revision })

  assert.deepEqual(read(), {
    ...before,
    asOf: iso(recheckAt),
    followUp: [
      { ...before.followUp[0], status: 'suspended' },
      before.followUp[1],
      { id: reporting.id, status: 'normal', lastReportAt: iso(recheckAt), lastSequence: 1 },
    ],
  })
  assert.deepEqual(work(), originalWork)

  const successfulAudit = audit()
  assert.deepEqual(successfulAudit[0].map(row =>
    [row.operation_id, row.action, row.recorded_at, row.target_count]), [
    [operationId, 'start', iso(0), targets.length],
    [operationId, 'read', iso(firstReadAt), targets.length],
    [operationId, 'read', iso(recheckAt), targets.length],
  ])
  assert.deepEqual(successfulAudit[1].map(row =>
    [row.operation_id, row.id, row.generation, row.recorded_at]),
  [firstReadAt, recheckAt].flatMap(offset =>
    targets.map(({ id, generation }) => [operationId, id, generation, iso(offset)])))

  const missing = { status: 404, code: 'not-found' }
  assert.throws(() => read(viewer), { status: 403, code: 'forbidden' })
  assert.throws(() => read(other), missing)
  assert.deepEqual(audit(), successfulAudit)
  assert.deepEqual(work(), originalWork)

  registry.close()
  registry = undefined
  registry = open([reporting, paused, { ...unchanged, generation: 2, fingerprint: '4'.repeat(64) }])
  const workAfterRebinding = work()
  assert.throws(() => read(), missing)
  assert.deepEqual(audit(), successfulAudit)
  assert.deepEqual(work(), workAfterRebinding)
})
