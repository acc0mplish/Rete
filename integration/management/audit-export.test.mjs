import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createAuditOperator } from './audit-operator.mjs'
import { createRegistry } from './registry.mjs'
import { makeAuditRecord } from './registry/device-audit-fixture.mjs'
import { createDeviceAuditStore } from './registry/device-audit-store.mjs'
import { admin, device, start, viewer } from './tests/relay-alerts-fixture.mjs'

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-audit-export-'))
  const filename = join(directory, 'registry.sqlite')
  const db = new DatabaseSync(filename)
  const pc = device(1)
  const remote = device(2, 20, 'b')
  const config = {
    db: filename, devices: [pc, remote], members: [admin, viewer], syntheticDeviceAudits: true,
    organization: { id: 'synthetic-audit', label: 'Synthetic audit' },
    sites: ['a', 'b'].map(id => ({ id, label: id })),
    memberTeams: [{ id: 'Alpha', label: 'Synthetic team', memberIds: [viewer.id] }],
  }
  let registry = createRegistry(config)
  t.after(() => {
    registry.close()
    db.close()
    rmSync(directory, { recursive: true, force: true })
  })

  function share(target) {
    const { revision } = registry.teamBook(admin)
    const { editVersion } = registry.detail(admin, target.id).device
    return registry.teamBook(admin, { action: 'share', revision, id: target.id, teamId: 'Alpha', editVersion })
      .items.find(item => item.id === target.id).grantId
  }
  function record(target) {
    return registry.deviceAudit(target.fingerprint, {
      id: target.id, generation: target.generation, first: 1, records: [makeAuditRecord()],
    })
  }
  const tip = record(pc)
  record(remote)
  const grantId = share(pc)
  const remoteGrant = share(remote)
  const scope = { organization: config.organization.id, id: pc.id, generation: pc.generation }
  const query = { id: pc.id, generation: pc.generation, from: start, until: start + 1, teamId: 'Alpha', grantId }
  const settings = { permissionRevision: 'permissions-1', canExport: true }
  const open = (change = context => context) => createAuditOperator({
    db,
    verifyContext(principal, request) {
      const session = registry.me(principal)
      if (!session.permissions.organization || request.id !== pc.id ||
          (request.teamId !== null && request.teamId !== 'Alpha')) return null
      const { device: current } = registry.detail(principal, request.id)
      const assignment = db.prepare('SELECT generation, binding FROM assignment WHERE id = ?').get(request.id)
      return change({
        ...assignment, id: current.id, organization: session.organization.id, actor: principal,
        site: current.site.id, group: current.group?.id ?? null, revision: session.scopeRevision,
        teamId: request.teamId, canQuery: true, ...settings,
      })
    },
  })
  return {
    db, pc, scope, tip, query, remote, remoteGrant, open, settings, registry: () => registry,
    restart(overrides) {
      registry.close()
      registry = createRegistry({ ...config, ...overrides })
    },
    receipts() {
      return db.prepare('SELECT * FROM audit_export_receipts ORDER BY rowid').all()
    },
  }
}

test('exports only the immutable registry projections after committing a separate receipt', t => {
  const f = fixture(t)
  const operator = f.open()
  const snapshot = operator.query(admin, f.query)
  assert.equal(snapshot.rows.length, 2)
  assert.deepEqual(snapshot.rows[1], { source: 'admin', action: 'share', recordedAt: new Date(start).toISOString(), actor: 'self' })
  assert.equal(snapshot.rows[0].source, 'device')
  assert.deepEqual(operator.query(admin, { ...f.query, grantId: f.remoteGrant }).rows, [snapshot.rows[0]])
  assert.throws(() => operator.query(admin, { ...f.query, id: f.remote.id }), { status: 403, code: 'denied' })
  assert.throws(() => operator.query(viewer, f.query), { status: 403, code: 'denied' })
  assert.throws(() => { snapshot.rows = [] }, TypeError)

  const result = operator.export(admin, snapshot)
  assert.equal(result.status, 'exported')
  assert.deepEqual(JSON.parse(result.payload), { version: 1, rows: snapshot.rows })
  for (const secret of [f.pc.fingerprint, f.query.grantId, f.remote.id, f.tip.head, makeAuditRecord().peer, makeAuditRecord().session]) {
    assert.equal(result.payload.includes(secret), false)
  }
  const [receipt] = f.receipts()
  assert.equal(receipt.correlation_id, result.correlationId)
  assert.equal(receipt.issuer, admin.issuer)
  assert.equal(receipt.subject, admin.subject)
  assert.equal(receipt.role, 'admin')
  assert.equal(receipt.recorded_at, start)
  assert.equal(receipt.outcome, 'exported')
  assert.equal(receipt.row_count, 2)
  assert.equal(JSON.parse(receipt.scope).id, f.pc.id)
})

test('denies scope drift before projection reads and redacts denial and forged handles', t => {
  const f = fixture(t)
  let override = {}
  const operator = f.open(context => ({ ...context, ...override }))
  const snapshot = operator.query(admin, f.query)
  const unavailableRecord = f.db.prepare('UPDATE device_audit_records SET record = ?')
  unavailableRecord.run('corrupt')
  for (override of [
    { role: 'viewer', actor: viewer }, { organization: 'other-org' }, { site: 'b' }, { group: 'other-group' },
    { generation: 2 }, { binding: 'replacement' }, { permissionRevision: 'permissions-2' },
    { canExport: false }, { canQuery: false }, { revision: 'new-session' }, { teamId: 'Beta' },
    { actor: { ...admin, subject: 'other-subject' } },
  ]) {
    const result = operator.export(admin, snapshot)
    assert.deepEqual(Object.keys(result), ['status', 'correlationId'])
    assert.equal(result.status, 'denied')
    const { issuer, subject, role } = f.receipts().at(-1)
    if (override.canQuery === false) assert.deepEqual([issuer, subject, role], [admin.issuer, admin.subject, 'admin'])
    if (override.actor === viewer) assert.deepEqual([issuer, subject, role], [null, null, null])
  }
  override = {}
  assert.equal(operator.export(admin, { ...snapshot }).status, 'denied')
  assert.equal(operator.export(viewer, snapshot).status, 'denied')
  assert.equal(operator.export(admin, snapshot).status, 'unavailable')
  assert.equal(f.receipts().length, 15)
  for (const receipt of f.receipts()) {
    assert.equal(receipt.scope, null)
    assert.equal(receipt.row_count, 0)
    assert.equal(JSON.stringify(receipt).includes(f.pc.id), false)
    assert.equal(JSON.stringify(receipt).includes(f.query.grantId), false)
  }
})

test('blocks payloads when receipt storage ignores or rewrites the insert', t => {
  const f = fixture(t)
  const operator = f.open()
  const snapshot = operator.query(admin, f.query)
  f.db.exec(`
    CREATE TRIGGER ignore_export BEFORE INSERT ON audit_export_receipts
    WHEN NEW.outcome = 'exported' BEGIN SELECT RAISE(IGNORE); END;
  `)
  const result = operator.export(admin, snapshot)
  assert.equal(result.status, 'unavailable')
  assert.equal(Object.hasOwn(result, 'payload'), false)
  assert.deepEqual(f.receipts().map(row => row.outcome), ['unavailable'])
  f.db.exec(`
    DROP TRIGGER ignore_export;
    CREATE TRIGGER rewrite_receipt AFTER INSERT ON audit_export_receipts
    BEGIN UPDATE audit_export_receipts SET issuer = 'replaced' WHERE correlation_id = NEW.correlation_id; END;
  `)
  assert.throws(() => operator.export(admin, snapshot), { status: 503, code: 'unavailable' })
  assert.deepEqual(f.receipts().map(row => row.outcome), ['unavailable'])
})

test('assignment changes, snapshot expiry, and device retention hold across reopen', t => {
  const f = fixture(t)
  const operator = f.open()
  const original = operator.query(admin, f.query)
  const { editVersion } = f.registry().detail(admin, f.pc.id).device
  f.registry().assign(admin, { targets: [{ id: f.pc.id, editVersion }], changes: { group: 'New group' } })
  assert.equal(operator.export(admin, original).status, 'denied')
  const snapshot = operator.query(admin, f.query)
  assert.equal(operator.export(admin, snapshot).status, 'exported')
  t.mock.timers.setTime(start + 300_000)
  assert.equal(operator.export(admin, snapshot).status, 'denied')
  const beforeRetention = operator.query(admin, f.query)
  const retention = createDeviceAuditStore(f.db, { now: () => start + 86_400_000 })
  assert.equal(retention.expire(f.scope, { days: 1, checkpoint: { next: f.tip.next, head: f.tip.head } }).expired, 1)
  assert.equal(operator.export(admin, beforeRetention).status, 'denied')
  f.restart()
  const restarted = f.open()
  assert.equal(restarted.export(admin, snapshot).status, 'denied')
  assert.deepEqual(restarted.query(admin, f.query).rows, [snapshot.rows[1]])
  assert.deepEqual(f.receipts().map(row => row.outcome), ['denied', 'exported', 'denied', 'denied', 'denied'])
})

test('denies a query-only actor and a changed admin projection', t => {
  const f = fixture(t)
  const operator = f.open()
  f.settings.canExport = false
  const readOnly = operator.query(admin, f.query)
  assert.equal(readOnly.rows.length, 2)
  assert.equal(operator.export(admin, readOnly).status, 'denied')

  f.settings.canExport = true
  const original = operator.query(admin, f.query)
  const registry = f.registry()
  const { revision } = registry.teamBook(admin)
  registry.teamBook(admin, { action: 'revoke', revision, grantId: f.query.grantId })
  assert.equal(operator.export(admin, original).status, 'denied')
  const refreshed = operator.query(admin, f.query)
  assert.deepEqual(refreshed.rows.slice(1).map(row => row.action), ['revoke', 'share'])
  assert.equal(operator.export(admin, refreshed).status, 'exported')
})
