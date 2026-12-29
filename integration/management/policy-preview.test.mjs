import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { actorHash } from './registry/receipts.mjs'

const issuer = 'https://localhost:9445'
const admin = { id: 'admin', issuer, subject: 'admin', role: 'admin', sites: ['s1', 's2'] }
const viewer = { id: 'viewer', issuer, subject: 'viewer', role: 'viewer', sites: ['s1'] }
const invalid = { status: 400, code: 'invalid-preview' }
const missing = { status: 404, code: 'not-found' }
const stale = { status: 409, code: 'stale-preview' }

function fixture(t, count = 2) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-policy-preview-'))
  const db = join(directory, 'fleet.sqlite')
  t.after(() => rmSync(directory, { force: true, recursive: true }))
  const devices = Array.from({ length: count }, (_, index) => ({
    id: `pc${index + 1}`, name: 'Office', site: index === 1 ? 's2' : 's1',
    generation: index + 1, fingerprint: index.toString(16).padStart(64, '0'),
  }))
  const open = overrides => createRegistry({
    db, devices, members: [admin, viewer], organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 's1', label: 'Seoul' }, { id: 's2', label: 'Busan' }],
    ...overrides,
  })
  const registry = open()
  t.after(() => registry.close())
  const detail = id => registry.detail(admin, id).device
  const target = id => ({ id, editVersion: detail(id).editVersion })
  const assignGroup = (id, group) =>
    registry.assign(admin, { targets: [target(id)], changes: { group } })
  const draft = (ids = ['pc1']) => ({
    module: 'terminal', organization: 'allow', group: null, device: null, targets: ids.map(target),
  })
  return { registry, db, devices, detail, assignGroup, draft, open }
}

function inspectAudit(t, db) {
  const reader = new DatabaseSync(db, { readOnly: true })
  t.after(() => reader.close())
  const audit = () => reader.prepare('SELECT * FROM policy_preview_audit ORDER BY rowid')
    .all().map(row => ({ ...row }))
  const snapshot = () => {
    const schema = reader.prepare(`
      SELECT type, name, tbl_name, sql FROM sqlite_schema
      WHERE tbl_name <> 'policy_preview_audit' ORDER BY type, name
    `).all()
    const tables = schema.filter(({ type }) => type === 'table').map(({ name }) =>
      reader.prepare(`SELECT * FROM "${name.replaceAll('"', '""')}"`).all())
    return { schema, tables }
  }
  return { audit, snapshot }
}

function auditRow(module, target_count, observation_requested, observed_count) {
  return {
    organization_id: 'org', actor_hash: actorHash(admin), recorded_at: new Date().toISOString(),
    module, target_count, observation_requested, observed_count,
  }
}

test('preview exposes only fresh, selected-module observations for opted-in administrators', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { registry, db, devices: [device], detail, draft, open } = fixture(t)
  const { audit } = inspectAudit(t, db)
  const report = { id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.2.3' }
  const observed = { version: 2, local: 'allow', effective: 'approval_required' }
  registry.report(device.fingerprint, { ...report, policyObservation: { terminal: observed } })
  const receivedAt = detail(device.id).lastReportAt
  const body = draft([device.id, 'pc2'])
  const legacy = registry.previewPolicy(admin, body)
  assert.equal(legacy.items[0].local, 'unknown')
  assert.equal(legacy.items[0].effective, 'unknown')
  assert.equal(Object.hasOwn(legacy.items[0], 'observation'), false)
  assert.deepEqual(registry.previewPolicy(admin, body, true), {
    ...legacy,
    items: [{
      ...legacy.items[0], local: observed.local, effective: observed.effective,
      observation: { version: observed.version, receivedAt },
    }, legacy.items[1]],
  })
  const otherModule = { ...body, module: 'clipboard.text-image' }
  assert.deepEqual(registry.previewPolicy(admin, otherModule, true), registry.previewPolicy(admin, otherModule))
  assert.throws(() => registry.previewPolicy(viewer, body, true), { status: 403, code: 'forbidden' })
  assert.deepEqual(audit(), [
    auditRow(body.module, 2, 0, 0),
    auditRow(body.module, 2, 1, 1),
    auditRow(otherModule.module, 2, 1, 0),
    auditRow(otherModule.module, 2, 0, 0),
  ])

  const outage = open({ collectionOutages: [{ site: device.site, lastConfirmedAt: receivedAt }] })
  t.after(() => outage.close())
  const outageBody = {
    ...body, targets: body.targets.map(({ id }) => ({ id, editVersion: outage.detail(admin, id).device.editVersion })),
  }
  assert.equal(outage.detail(admin, device.id).device.reportState, 'normal')
  assert.deepEqual(outage.previewPolicy(admin, outageBody, true), outage.previewPolicy(admin, outageBody))

  const suspended = registry.controlReport(admin, device.id, {
    action: 'suspend', revision: detail(device.id).reportControl.revision,
  })
  assert.deepEqual(registry.previewPolicy(admin, body, true), legacy)
  registry.controlReport(admin, device.id, { action: 'resume', revision: suspended.revision })
  t.mock.timers.tick(181_000)
  assert.equal(detail(device.id).reportState, 'delayed')
  assert.deepEqual(registry.previewPolicy(admin, body, true), legacy)

  registry.report(device.fingerprint, { ...report, sequence: 2 })
  assert.deepEqual(registry.previewPolicy(admin, body, true), legacy)
})

test('preview preserves order and matches exceptions by current site-specific group and installation ID', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { registry, db, detail, assignGroup, draft } = fixture(t, 3)
  const { audit, snapshot } = inspectAudit(t, db)
  assignGroup('pc1', 'Office')
  assignGroup('pc2', 'Office')
  const firstGroup = detail('pc1').group.id
  const secondGroup = detail('pc2').group.id
  assert.notEqual(firstGroup, secondGroup)

  const body = {
    ...draft(['pc2', 'pc1', 'pc3']), module: 'clipboard.text-image',
    group: { id: firstGroup, action: 'approval_required' },
    device: { id: 'pc1', action: 'deny' },
  }
  const before = snapshot()
  const beforeAudit = audit()
  assert.deepEqual(registry.previewPolicy(admin, body), {
    scopeRevision: registry.me(admin).scopeRevision, module: 'clipboard.text-image',
    items: [
      {
        id: 'pc2', generation: 2, groupId: secondGroup, organization: 'allow',
        group: null, device: null, proposed: 'allow', conflict: false,
        local: 'unknown', effective: 'unknown',
      },
      {
        id: 'pc1', generation: 1, groupId: firstGroup, organization: 'allow',
        group: 'approval_required', device: 'deny', proposed: 'deny', conflict: true,
        local: 'unknown', effective: 'unknown',
      },
      {
        id: 'pc3', generation: 3, groupId: null, organization: 'allow',
        group: null, device: null, proposed: 'allow', conflict: false,
        local: 'unknown', effective: 'unknown',
      },
    ],
  })
  const equalActions = {
    ...body, organization: 'approval_required', device: { id: 'pc1', action: 'approval_required' },
  }
  const [, equal] = registry.previewPolicy(admin, equalActions).items
  assert.equal(equal.proposed, 'approval_required')
  assert.equal(equal.conflict, false)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(audit(), [...beforeAudit, auditRow(body.module, 3, 0, 0), auditRow(body.module, 3, 0, 0)])
})

test('live collection outage hides observations without changing the policy draft', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { registry, db, devices: [device], detail, assignGroup, draft } = fixture(t, 3)
  const { audit, snapshot } = inspectAudit(t, db)
  assignGroup('pc1', 'Office')
  assignGroup('pc3', 'Office')
  const groupId = detail('pc1').group.id
  assert.equal(detail('pc3').group.id, groupId)

  const observed = { version: 2, local: 'deny', effective: 'deny' }
  registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.2.3',
    policyObservation: { terminal: observed },
  })
  const receivedAt = detail(device.id).lastReportAt
  assert.ok(receivedAt)
  const body = {
    ...draft(['pc3', 'pc1']),
    group: { id: groupId, action: 'approval_required' },
    device: { id: 'pc1', action: 'deny' },
  }
  const withoutEvidence = {
    scopeRevision: registry.me(admin).scopeRevision, module: body.module,
    items: [
      {
        id: 'pc3', generation: 3, groupId, organization: 'allow',
        group: 'approval_required', device: null, proposed: 'approval_required', conflict: true,
        local: 'unknown', effective: 'unknown',
      },
      {
        id: 'pc1', generation: 1, groupId, organization: 'allow',
        group: 'approval_required', device: 'deny', proposed: 'deny', conflict: true,
        local: 'unknown', effective: 'unknown',
      },
    ],
  }
  const withEvidence = {
    ...withoutEvidence,
    items: [withoutEvidence.items[0], {
      ...withoutEvidence.items[1], local: observed.local, effective: observed.effective,
      observation: { version: observed.version, receivedAt },
    }],
  }
  const writer = new DatabaseSync(db)
  t.after(() => writer.close())
  const setOutage = writer.prepare('UPDATE site_review_outage SET active = ? WHERE site = ?')
  const before = snapshot()
  const beforeAudit = audit()
  assert.deepEqual(registry.previewPolicy(admin, body, true), withEvidence)
  assert.deepEqual(snapshot(), before)

  assert.equal(setOutage.run(1, device.site).changes, 1)
  const duringOutage = snapshot()
  assert.deepEqual(registry.previewPolicy(admin, body, true), withoutEvidence)
  assert.deepEqual(snapshot(), duringOutage)

  assert.equal(setOutage.run(0, device.site).changes, 1)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(registry.previewPolicy(admin, body, true), withEvidence)
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(audit(), [
    ...beforeAudit,
    auditRow(body.module, 2, 1, 1),
    auditRow(body.module, 2, 1, 0),
    auditRow(body.module, 2, 1, 1),
  ])
})

test('preview checks administrator, shape, access, versions and exception membership in order', t => {
  const { registry, db, detail, assignGroup, draft } = fixture(t)
  const { audit } = inspectAudit(t, db)
  assignGroup('pc1', 'Office')
  const original = {
    ...draft(), group: { id: detail('pc1').group.id, action: 'deny' },
  }
  assignGroup('pc1', null)
  const unknown = { id: 'missing', editVersion: original.targets[0].editVersion }

  assert.throws(() => registry.previewPolicy({ ...viewer, role: 'admin' }, null), {
    status: 403, code: 'forbidden',
  })
  assert.throws(() => registry.previewPolicy(admin, { ...original, targets: [unknown, null] }), invalid)
  assert.throws(() => registry.previewPolicy(admin, {
    ...original, targets: [...original.targets, unknown],
  }), missing)
  assert.throws(() => registry.previewPolicy(admin, original), stale)
  assert.throws(() => registry.previewPolicy(admin, { ...original, targets: draft().targets }), invalid)
  assert.throws(() => registry.previewPolicy(admin, {
    ...draft(), device: { id: 'pc2', action: 'deny' },
  }), invalid)
  assert.deepEqual(audit(), [])
})

test('preview accepts 100 targets and rejects malformed or duplicate input', t => {
  const { registry, devices, draft } = fixture(t, 101)
  const ids = devices.map(device => device.id)
  assert.deepEqual(registry.previewPolicy(admin, draft(ids.slice(0, 100))).items.map(item => item.id),
    ids.slice(0, 100))

  const body = draft()
  for (const malformed of [
    null,
    draft(ids),
    { ...body, targets: [] },
    { ...body, targets: [...body.targets, ...body.targets] },
    { ...body, targets: [{ ...body.targets[0], editVersion: 'short' }] },
    { ...body, targets: [{ ...body.targets[0], generation: 1 }] },
    { ...body, module: 'clipboard' },
    { ...body, organization: 'approve' },
    { ...body, group: { id: 'pc1', action: 'deny' } },
    { ...body, device: { id: 'pc1', action: 'deny', extra: true } },
    { ...body, scopeRevision: 'extra' },
  ]) {
    assert.throws(() => registry.previewPolicy(admin, malformed), invalid)
  }
})

test('preview rejects inactive and changed installation bindings', t => {
  const { registry, db, devices: [device], draft } = fixture(t)
  const body = draft()
  const writer = new DatabaseSync(db)
  t.after(() => writer.close())

  writer.prepare('UPDATE installation SET active = 0 WHERE id = ?').run(device.id)
  assert.throws(() => registry.previewPolicy(admin, body), missing)
  writer.prepare('UPDATE installation SET active = 1, fingerprint = ? WHERE id = ?')
    .run('f'.repeat(64), device.id)
  assert.throws(() => registry.previewPolicy(admin, body), missing)
  writer.prepare('UPDATE installation SET fingerprint = ?, generation = 9 WHERE id = ?')
    .run(device.fingerprint, device.id)
  writer.prepare('UPDATE assignment SET generation = 9 WHERE id = ?').run(device.id)
  assert.throws(() => registry.previewPolicy(admin, body), missing)
  writer.prepare('UPDATE installation SET generation = ? WHERE id = ?').run(device.generation, device.id)
  writer.prepare("UPDATE assignment SET generation = ?, site = 's2' WHERE id = ?")
    .run(device.generation, device.id)
  assert.throws(() => registry.previewPolicy(admin, body), missing)
})

test('view-only preview preserves draft precedence and isolates terminal observations in both modes', t => {
  t.mock.timers.enable({ apis: ['Date'], now: Date.now() })
  const { registry, db, devices: [device], detail, assignGroup, draft } = fixture(t, 3)
  const { audit, snapshot } = inspectAudit(t, db)
  assignGroup(device.id, 'Office')
  const groupId = detail(device.id).group.id
  const terminal = { version: 2, local: 'deny', effective: 'deny' }
  registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.2.3',
    policyObservation: { terminal },
  })
  const receivedAt = detail(device.id).lastReportAt
  assert.ok(receivedAt)

  const body = {
    ...draft(['pc3', device.id, 'pc2']), module: 'session.view-only',
    group: { id: groupId, action: 'deny' },
    device: { id: device.id, action: 'approval_required' },
  }
  const expected = {
    scopeRevision: registry.me(admin).scopeRevision, module: body.module,
    items: [
      {
        id: 'pc3', generation: 3, groupId: null, organization: 'allow',
        group: null, device: null, proposed: 'allow', conflict: false,
        local: 'unknown', effective: 'unknown',
      },
      {
        id: device.id, generation: device.generation, groupId, organization: 'allow',
        group: 'deny', device: 'approval_required', proposed: 'deny', conflict: true,
        local: 'unknown', effective: 'unknown',
      },
      {
        id: 'pc2', generation: 2, groupId: null, organization: 'allow',
        group: null, device: null, proposed: 'allow', conflict: false,
        local: 'unknown', effective: 'unknown',
      },
    ],
  }
  const before = snapshot()
  let preview
  assert.doesNotThrow(() => { preview = registry.previewPolicy(admin, body) })
  assert.deepEqual(preview, expected)
  assert.deepEqual(registry.previewPolicy(admin, body, true), expected)
  assert.deepEqual(registry.previewPolicy(admin, { ...body, module: 'terminal' }, true), {
    ...expected, module: 'terminal',
    items: [expected.items[0], {
      ...expected.items[1], local: terminal.local, effective: terminal.effective,
      observation: { version: terminal.version, receivedAt },
    }, expected.items[2]],
  })
  assert.deepEqual(snapshot(), before)
  assert.deepEqual(audit(), [
    auditRow(body.module, 3, 0, 0),
    auditRow(body.module, 3, 1, 0),
    auditRow('terminal', 3, 1, 1),
  ])
})

test('view-only preview rejects viewers and stale targets without auditing either mode', t => {
  const { registry, db, assignGroup, draft } = fixture(t)
  const { audit } = inspectAudit(t, db)
  const body = { ...draft(), module: 'session.view-only' }
  assignGroup('pc1', 'Office')
  assert.notEqual(draft().targets[0].editVersion, body.targets[0].editVersion)

  for (const options of [[], [true]]) {
    assert.throws(() => registry.previewPolicy(viewer, body, ...options), {
      status: 403, code: 'forbidden',
    })
    assert.throws(() => registry.previewPolicy(admin, body, ...options), stale)
  }
  assert.deepEqual(audit(), [])
})
