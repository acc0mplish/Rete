import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validPolicyObservation } from './registry/policy-observation.mjs'

const module = 'session.view-only'
const receivedAt = '2026-12-27T00:00:00.000Z'
const admin = { id: 'admin', issuer: 'issuer', subject: 'admin', role: 'admin', sites: [] }
const sites = ['north', 'south'].map(id => ({ id, label: id }))
const devices = sites.map(({ id: site }, index) => ({
  id: `pc${index + 1}`, name: site, site, generation: index + 1,
  fingerprint: String(index + 1).repeat(64),
}))
const viewOnly = { version: 3, local: 'deny', effective: 'deny' }
const terminal = { version: 7, local: 'allow', effective: 'approval_required' }
const clipboard = { version: 4, local: 'allow', effective: 'allow' }
const viewReport = { [module]: viewOnly }
const legacy = { terminal, 'clipboard.text-image': clipboard }
const mixed = { ...legacy, ...viewReport }
const unknown = { local: 'unknown', effective: 'unknown' }
const observed = {
  local: 'deny', effective: 'deny', observation: { version: viewOnly.version, receivedAt },
}
const unavailable = { status: 503, code: 'unavailable' }

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.parse(receivedAt) })
  const directory = mkdtempSync(join(tmpdir(), 'rete-view-only-observation-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  let sql
  t.after(() => {
    sql?.close()
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function reopen() {
    sql?.close()
    sql = undefined
    registry?.close()
    registry = undefined
    registry = createRegistry({
      db, sites, devices, members: [admin], organization: { id: 'org', label: 'Organization' },
    })
    sql = new DatabaseSync(db)
  }
  reopen()

  return {
    reopen,
    get sql() { return sql },
    submit(index, sequence, policyObservation) {
      const { id, generation, fingerprint } = devices[index]
      return registry.report(fingerprint, {
        id, generation, sequence, os: 'linux', version: '1.0.0',
        ...(policyObservation !== undefined && { policyObservation }),
      })
    },
    detail: () => registry.detail(admin, devices[0].id, true, true).device,
    preview(includeObservation) {
      const targets = devices.map(({ id }) => ({ id, editVersion: registry.detail(admin, id).device.editVersion }))
      return registry.previewPolicy(admin, { module, organization: 'allow', group: null, device: null, targets },
        includeObservation)
    },
    audit() {
      return sql.prepare(`
        SELECT module, target_count, observation_requested, observed_count
        FROM policy_preview_audit ORDER BY rowid
      `).all().map(row => ({ ...row }))
    },
  }
}

function auditRow(observation_requested, observed_count) {
  return { module, target_count: devices.length, observation_requested, observed_count }
}

function assertPreview(f, includeObservation, first = unknown) {
  const page = f.preview(includeObservation)
  assert.equal(page.module, module)
  assert.deepEqual(page.items, devices.map(({ id, generation }, index) => ({
    id, generation, groupId: null, organization: 'allow', group: null, device: null,
    proposed: 'allow', conflict: false, ...(index === 0 ? first : unknown),
  })))
}

test('view-only validation accepts local deny with effective deny and rejects effective allow', () => {
  assert.equal(validPolicyObservation(viewReport), true)
  assert.equal(validPolicyObservation({ [module]: { ...viewOnly, effective: 'allow' } }), false)
})

test('view-only observations survive restart, stay out of the legacy draft and detail, and clear on omission', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(0, 1, viewReport), { accepted: true })
  assert.deepEqual(f.submit(1, 1, legacy), { accepted: true })
  assertPreview(f, undefined)
  assertPreview(f, true, observed)
  assert.deepEqual(f.detail().policyHistory, [{ sequence: 1, observation: null }])

  f.reopen()
  assertPreview(f, true, observed)
  assert.deepEqual(f.submit(0, 2, mixed), { accepted: true })
  assertPreview(f, true, observed)
  assert.deepEqual(f.detail().policyHistory, [
    { sequence: 2, observation: legacy },
    { sequence: 1, observation: null },
  ])
  assert.deepEqual(f.detail().policyEvidence, {
    terminal: { ...terminal, receivedAt },
    'clipboard.text-image': { ...clipboard, receivedAt },
  })

  assert.deepEqual(f.submit(0, 3), { accepted: true })
  assertPreview(f, true)
  const { binding } = f.sql.prepare('SELECT binding FROM assignment WHERE id = ?').get(devices[0].id)
  assert.equal(f.sql.prepare('SELECT 1 FROM report_policy_observation WHERE binding = ?').get(binding), undefined)
  assert.deepEqual(f.detail().policyHistory, [
    { sequence: 3, observation: null },
    { sequence: 2, observation: legacy },
    { sequence: 1, observation: null },
  ])
  assert.deepEqual(f.audit(), [auditRow(0, 0), auditRow(1, 1), auditRow(1, 1), auditRow(1, 1), auditRow(1, 0)])
})

test('view-only local deny requires effective deny without replacing accepted evidence', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(0, 1, viewReport), { accepted: true })
  for (const effective of ['allow', 'approval_required', undefined]) {
    assert.throws(() => f.submit(0, 2, { [module]: { ...viewOnly, effective } }), {
      status: 400, code: 'invalid-report',
    })
  }
  assertPreview(f, true, observed)
  assert.deepEqual(f.submit(0, 2), { accepted: true })
  assertPreview(f, true)
})

const reordered = {
  [module]: { effective: viewOnly.effective, local: viewOnly.local, version: viewOnly.version },
  'clipboard.text-image': clipboard,
  terminal,
}

test('view-only preview compares stored observations independently of JSON key order', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(0, 1, mixed), { accepted: true })
  assert.equal(f.sql.prepare('UPDATE report_history SET policy_observation = ?')
    .run(JSON.stringify(reordered)).changes, 1)
  assertPreview(f, true, observed)
})

for (const [damage, statement, args = []] of [
  ['missing current row', 'DELETE FROM report_policy_observation'],
  ['missing history observation', 'UPDATE report_history SET policy_observation = NULL'],
  ['missing history row', 'DELETE FROM report_history'],
  ['wrong current sequence', 'UPDATE report_policy_observation SET sequence = 2'],
  ['wrong history sequence', 'UPDATE report_history SET sequence = 2'],
  ['wrong history receipt', 'UPDATE report_history SET received_at = ?', ['2026-12-26T00:00:00.000Z']],
  ['malformed current JSON', 'UPDATE report_policy_observation SET observation = ?', ['{']],
  ['malformed history JSON', 'UPDATE report_history SET policy_observation = ?', ['{']],
  ['invalid current observation', 'UPDATE report_policy_observation SET observation = ?', ['{}']],
  ['invalid history observation', 'UPDATE report_history SET policy_observation = ?', ['{}']],
  ['different valid observations', 'UPDATE report_history SET policy_observation = ?',
    [JSON.stringify({ [module]: { ...viewOnly, version: 9 } })]],
]) {
  test(`view-only observed preview fails closed with ${damage}`, t => {
    const f = fixture(t)
    assert.deepEqual(f.submit(0, 1, viewReport), { accepted: true })
    assertPreview(f, true, observed)
    assert.equal(f.sql.prepare(statement).run(...args).changes, 1)
    assert.throws(() => f.preview(true), unavailable)
    assert.deepEqual(f.audit(), [auditRow(1, 1)])
    assertPreview(f, false)
    assert.deepEqual(f.audit(), [auditRow(1, 1), auditRow(0, 0)])
  })
}

test('detail checks existing modules against the full latest view-only history before filtering', t => {
  const f = fixture(t)
  assert.deepEqual(f.submit(0, 1, mixed), { accepted: true })
  assert.deepEqual(f.detail().policyHistory, [{ sequence: 1, observation: legacy }])

  assert.equal(f.sql.prepare('UPDATE report_history SET policy_observation = ?')
    .run(JSON.stringify(viewReport)).changes, 1)
  assert.throws(() => f.detail(), unavailable)
  assert.throws(() => f.preview(true), unavailable)
  assert.deepEqual(f.audit(), [])
})
