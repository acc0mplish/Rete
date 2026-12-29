import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuditLifecycle } from './audit-lifecycle.mjs'
import { createAuditOperator } from './audit-operator.mjs'
import { assignGroup, auditConfig, otherPc, pc } from './audit-operator-test-helpers.mjs'
import { createDeviceAuditReplay } from './device-audit-replay.mjs'
import { createRegistry } from './registry.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { admin, start, viewer } from './tests/relay-alerts-fixture.mjs'

const day = 86_400_000
const login = '1'.repeat(32)
const teamId = 'synthetic-team'
const scope = { organization: auditConfig.organization.id, id: pc.id, generation: pc.generation }
const query = { id: pc.id, generation: pc.generation, from: start, until: start + day + 1 }

test('reconciles synthetic device types, exact grant history and independently witnessed expiry', async t => {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const dir = mkdtempSync(join(tmpdir(), 'rete-audit-reconciliation-'))
  const filename = join(dir, 'registry.sqlite')
  const ledgerName = join(dir, 'witness.sqlite')
  const config = {
    ...auditConfig, db: filename,
    memberTeams: [{ id: teamId, label: 'Synthetic team', memberIds: [viewer.id] }],
  }
  let registry, collector, ledger, lifecycle
  function close() {
    collector?.close()
    ledger?.close()
    registry?.close()
    collector = ledger = registry = undefined
  }
  t.after(() => {
    close()
    rmSync(dir, { recursive: true, force: true })
  })

  registry = createRegistry(config)
  assert.equal(registry.auditQueries, null)
  assert.throws(() => registry.deviceAudit(pc.fingerprint, {}), { status: 404, code: 'not-found' })
  function open() {
    close()
    registry = createRegistry({ ...config, syntheticDeviceAudits: true })
    collector = new DatabaseSync(filename)
    ledger = new DatabaseSync(ledgerName)
    lifecycle = createAuditLifecycle(ledger, collector)
  }
  open()
  assignGroup(registry, pc, 'Synthetic group')
  assignGroup(registry, otherPc, 'Other synthetic group')

  const summaries = [
    { event: 0, module: 'core.link' },
    { event: 1, module: 'core.link' },
    { event: 8, module: 'files.manager', summary: [42, 2] },
    { event: 8, module: 'net.port-forward', summary: [42424, 3] },
    { event: 9, module: 'core.link', reason: 1 },
  ]
  const records = []
  for (const fields of summaries) records.push(makeAuditRecord(records.at(-1)?.hash, fields))
  const submit = (target, first, batch) => registry.deviceAudit(target.fingerprint, {
    id: target.id, generation: target.generation, first, records: batch,
  })
  const sensitive = {
    original: 'synthetic-original-bytes', account: 'synthetic-account',
    filename: 'synthetic-private.txt', destination: 'synthetic.invalid', port: 42424,
  }
  for (const [key, value] of Object.entries(sensitive)) {
    assert.throws(() => submit(pc, 1, [{ ...records[0], [key]: value }]),
      { status: 400, code: 'invalid-audit' }, key)
  }
  function replay(expected) {
    return createDeviceAuditReplay({
      scope, approvedRecords: records,
      transport(key, body) {
        assert.deepEqual(key, scope)
        const ack = registry.deviceAudit(pc.fingerprint, body)
        assert.deepEqual([ack.accepted, ack.duplicate], expected)
        return ack
      },
    }).step()
  }
  assert.equal((await replay([records.length, 0])).status, 'complete')
  assert.equal((await replay([0, records.length])).status, 'complete')
  submit(otherPc, 1, [makeAuditRecord(undefined, { event: 2 })])
  const prefix = lifecycle.record(scope)
  assert.deepEqual(lifecycle.verify(scope), {
    checkpoint: prefix, anchor: { next: 1, head: records[0].previous }, expired: 0,
  })

  function share(id) {
    const { revision } = registry.teamBook(admin)
    const { editVersion } = registry.detail(admin, id).device
    const page = registry.teamBook(admin, { action: 'share', revision, id, teamId, editVersion })
    return page.items.find(item => item.id === id && item.teamId === teamId).grantId
  }
  const grantId = share(pc.id)
  const otherGrant = share(otherPc.id)
  const { revision } = registry.teamBook(admin)
  registry.teamBook(admin, { action: 'revoke', revision, grantId })

  const preview = () => registry.auditQueries.preview(admin, login, query)
  const exportPreview = entry => registry.auditQueries.export(admin, login, entry.previewId)
  const expected = records.map(({ timestamp, event, module, reason }, index) => ({
    source: 'device', sequence: index + 1, receivedAt: start, timestamp, event, module, reason,
  }))
  const selected = preview()
  assert.deepEqual(selected.rows, expected)
  const exported = exportPreview(selected)
  assert.deepEqual(exported, { version: 1, rows: expected })
  for (const value of [...Object.values(sensitive), records[0].peer, records[0].session, admin.issuer]) {
    assert.equal(JSON.stringify(exported).includes(String(value)), false, String(value))
  }

  // The registry device-only facade has no team input. Exercise grant selection
  // through the existing operator dependency with an explicitly scoped context.
  const { checkpoint } = lifecycle.verify(scope)
  const grantOperator = createAuditOperator({
    db: collector,
    verifyContext: (principal, input) => principal === admin &&
      input.id === scope.id && input.generation === scope.generation && input.teamId === teamId
      ? { ...scope, actor: admin, site: 'a', group: 'synthetic', teamId, binding: 'fixture-binding',
        revision: login, permissionRevision: 'fixture-permission', canQuery: true, canExport: true,
        checkpoint }
      : null,
  })
  const grantPreview = grantOperator.query(admin, { ...query, teamId, grantId })
  assert.deepEqual(grantPreview.rows, [...expected, ...['revoke', 'share'].map(action => ({
    source: 'admin', action, recordedAt: new Date(start).toISOString(), actor: 'self',
  }))])
  const grantExport = grantOperator.export(admin, grantPreview)
  assert.equal(grantExport.status, 'exported')
  assert.deepEqual(JSON.parse(grantExport.payload), { version: 1, rows: grantPreview.rows })
  assert.throws(() => grantOperator.query(admin, { ...query, teamId: 'other-team', grantId }),
    { status: 403, code: 'denied' })

  assert.deepEqual(grantOperator.query(admin, { ...query, teamId, grantId: otherGrant }).rows, expected)
  collector.exec(`CREATE TRIGGER block_admin_access BEFORE INSERT ON team_book_audit_access
    BEGIN SELECT RAISE(IGNORE); END;`)
  const blockedGrant = grantOperator.export(admin, grantPreview)
  assert.deepEqual(blockedGrant, { status: 'unavailable', correlationId: blockedGrant.correlationId })
  assert.throws(() => grantOperator.query(admin, { ...query, teamId, grantId }),
    { status: 503, code: 'unavailable' })
  collector.exec('DROP TRIGGER block_admin_access')

  const stale = preview()
  assignGroup(registry, pc, 'Changed synthetic group')
  assert.throws(() => exportPreview(stale), { status: 403, code: 'forbidden' })
  const blocked = preview()
  collector.exec(`CREATE TRIGGER block_export BEFORE INSERT ON audit_export_receipts
    WHEN NEW.outcome = 'exported' BEGIN SELECT RAISE(IGNORE); END;`)
  assert.throws(() => exportPreview(blocked), { status: 503, code: 'unavailable' })
  collector.exec('DROP TRIGGER block_export')

  t.mock.timers.setTime(start + day)
  const suffix = makeAuditRecord(prefix.head, { event: 1 })
  submit(pc, prefix.next, [suffix])
  assert.deepEqual(lifecycle.expire(scope, { days: 1 }), {
    expired: records.length, anchor: prefix, next: prefix.next + 1, head: suffix.hash,
  })
  const tip = lifecycle.record(scope)
  const beforeRestart = preview()
  open()
  assert.throws(() => exportPreview(beforeRestart), { status: 403, code: 'forbidden' })
  assert.equal((await replay([0, records.length])).status, 'complete')
  assert.deepEqual(lifecycle.verify(scope), { checkpoint: tip, anchor: prefix, expired: records.length })
  assert.equal(lifecycle.expire(scope, { days: 1 }).expired, 0)
  assert.deepEqual(preview().rows.map(row => [row.sequence, row.event]), [[prefix.next, suffix.event]])
  assert.deepEqual(preview().rows.map(row => row.receivedAt), [start + day])
  assert.equal(lifecycle.record({ ...scope, id: otherPc.id }).next, 2)
  const adminHistory = registry.teamBookAudit(admin, new URLSearchParams({
    device: pc.id, generation: String(pc.generation), site: pc.site, team: teamId, grant: grantId,
  }))
  assert.deepEqual(adminHistory.items.map(row => row.action), ['revoke', 'share'])
})
