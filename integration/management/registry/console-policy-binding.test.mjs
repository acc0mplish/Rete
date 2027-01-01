import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'

const ORG_ID = 'org-console-policy'
const SITE_ID = 'site-a'
const DEVICE_ID = 'device-a'
const FINGERPRINT = 'a'.repeat(64)
const NEXT_FINGERPRINT = 'c'.repeat(64)
const ADMIN = Object.freeze({
  id: 'admin-a', issuer: 'https://issuer.example', subject: 'admin-a', role: 'admin',
  sites: [SITE_ID], label: 'Admin A',
})
const MEMBER = Object.freeze({ id: ADMIN.id, issuer: ADMIN.issuer, subject: ADMIN.subject })
const VIEWER_CONFIG = Object.freeze({
  id: 'viewer-a', issuer: 'https://issuer.example', subject: 'viewer-a', role: 'viewer',
  sites: [SITE_ID], label: 'Viewer A',
})
const VIEWER = Object.freeze({
  id: VIEWER_CONFIG.id, issuer: VIEWER_CONFIG.issuer, subject: VIEWER_CONFIG.subject,
})
const OTHER_DEVICE_ID = 'device-b'
const OTHER_FINGERPRINT = 'd'.repeat(64)

function fixture(dbPath, {
  generation = 1, fingerprint = FINGERPRINT, devices, members = [ADMIN],
} = {}) {
  return {
    db: dbPath,
    organization: { id: ORG_ID, label: 'Console Policy Org' },
    sites: [{ id: SITE_ID, label: 'Site A' }],
    devices: devices ?? [{ id: DEVICE_ID, name: 'Device A', site: SITE_ID, generation, fingerprint }],
    members,
    plannedAssets: [],
    enrollmentCandidates: [],
    memberTeams: [],
    versionTargets: { linux: '2.0.0' },
  }
}

function forbidden(error) {
  return error.status === 403 && error.code === 'forbidden'
}

function staleScope(error) {
  return error.status === 409 && error.code === 'stale-scope'
}

function report(registry, { generation = 1, fingerprint = FINGERPRINT } = {}) {
  assert.deepEqual(registry.report(fingerprint, {
    id: DEVICE_ID,
    generation,
    sequence: 1,
    os: 'linux',
    version: '2.0.0',
  }), { accepted: true })
}

test('requires a current report and returns an immutable derived policy binding', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })

  assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT), forbidden)
  report(registry)

  const binding = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
  assert.deepEqual(Object.keys(binding).sort(), [
    'binding', 'editVersion', 'generation', 'groupId', 'id', 'sequence', 'site',
  ])
  assert.equal(binding.id, DEVICE_ID)
  assert.equal(binding.site, SITE_ID)
  assert.equal(binding.generation, 1)
  assert.equal(binding.sequence, 1)
  assert.equal(binding.groupId, null)
  assert.equal(typeof binding.binding, 'string')
  assert.match(binding.editVersion, /^[0-9a-f]{64}$/)
  assert.equal(binding.editVersion, registry.detail(MEMBER, DEVICE_ID).device.editVersion)
  assert.equal(Object.isFrozen(binding), true)
  assert.equal('fingerprint' in binding, false)
  assert.equal(JSON.stringify(binding).includes(FINGERPRINT), false)

  assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 1, 'b'.repeat(64)), forbidden)
  assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 2, FINGERPRINT), forbidden)
  assert.throws(() => registry.consolePolicyBinding('unknown', 1, FINGERPRINT), forbidden)
  assert.throws(() => registry.consolePolicyBinding(null, null, null), forbidden)
})

test('rejects a previous enrollment after generation turnover until the new generation reports', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  let registry = createRegistry(fixture(dbPath))
  try {
    report(registry)
    const previous = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
    assert.equal(previous.generation, 1)

    registry.close()
    registry = null
    registry = createRegistry(fixture(dbPath, { generation: 2, fingerprint: NEXT_FINGERPRINT }))
    assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT), forbidden)
    assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 2, NEXT_FINGERPRINT), forbidden)

    report(registry, { generation: 2, fingerprint: NEXT_FINGERPRINT })
    const current = registry.consolePolicyBinding(DEVICE_ID, 2, NEXT_FINGERPRINT)
    assert.equal(current.generation, 2)
    assert.notEqual(current.binding, previous.binding)
  } finally {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('derives group identity and revision from the current assignment projection', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)

  const initial = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
  assert.equal(initial.groupId, null)

  assert.deepEqual(registry.assign(MEMBER, {
    targets: [{ id: DEVICE_ID, editVersion: initial.editVersion }],
    changes: { group: 'Alpha' },
  }), { updated: 1 })
  const alpha = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
  const alphaDetail = registry.detail(MEMBER, DEVICE_ID).device
  assert.equal(alpha.groupId, alphaDetail.group.id)
  assert.equal(alpha.editVersion, alphaDetail.editVersion)
  assert.notEqual(alpha.groupId, null)
  assert.notEqual(alpha.groupId, 'Alpha')
  assert.notEqual(alpha.editVersion, initial.editVersion)

  const forged = registry.consolePolicyBinding(
    DEVICE_ID, 1, FINGERPRINT,
    { group: 'Injected', organizationId: 'other', member: MEMBER, binding: 'injected' },
  )
  assert.deepEqual(forged, alpha)

  assert.deepEqual(registry.assign(MEMBER, {
    targets: [{ id: DEVICE_ID, editVersion: alpha.editVersion }],
    changes: { group: 'Beta' },
  }), { updated: 1 })
  const beta = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
  assert.notEqual(beta.groupId, alpha.groupId)
  assert.notEqual(beta.editVersion, alpha.editVersion)
  assert.equal(beta.editVersion, registry.detail(MEMBER, DEVICE_ID).device.editVersion)

  assert.deepEqual(registry.assign(MEMBER, {
    targets: [{ id: DEVICE_ID, editVersion: beta.editVersion }],
    changes: { group: null },
  }), { updated: 1 })
  const cleared = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
  assert.equal(cleared.groupId, null)
  assert.notEqual(cleared.editVersion, beta.editVersion)
})

test('blocks suspended devices and rejects unknown identities', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)

  const control = registry.detail(MEMBER, DEVICE_ID).device.reportControl
  const suspended = registry.controlReport(MEMBER, DEVICE_ID, {
    action: 'suspend',
    revision: control.revision,
  })
  assert.equal(suspended.suspended, true)
  assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT), forbidden)

  const next = registry.detail(MEMBER, DEVICE_ID).device.reportControl
  const resumed = registry.controlReport(MEMBER, DEVICE_ID, {
    action: 'resume',
    revision: next.revision,
  })
  assert.equal(resumed.suspended, false)
  assert.equal(registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT).id, DEVICE_ID)
  assert.throws(() => registry.consolePolicyBinding('unknown', 1, FINGERPRINT), forbidden)
})

test('rejects stale reports', t => {
  const start = Date.parse('2027-01-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)

  assert.equal(registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT).sequence, 1)
  t.mock.timers.tick(365 * 24 * 60 * 60 * 1000)
  assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT), forbidden)
})

test('bulk policy targets require an admin and the exact current scope revision', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath, { members: [ADMIN, VIEWER_CONFIG] }))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)

  const { scopeRevision } = registry.me(MEMBER)
  assert.throws(() => registry.consolePolicyTargets(VIEWER, scopeRevision), forbidden)
  assert.throws(() => registry.consolePolicyTargets(MEMBER, '0'.repeat(64)), staleScope)
  assert.throws(() => registry.consolePolicyTargets(MEMBER, scopeRevision.slice(1)), staleScope)

  const targets = registry.consolePolicyTargets(MEMBER, scopeRevision)
  assert.equal(targets instanceof Map, true)
  assert.deepEqual([...targets.keys()], [DEVICE_ID])
  const target = targets.get(DEVICE_ID)
  assert.deepEqual(Object.keys(target).sort(), [
    'binding', 'editVersion', 'generation', 'groupId', 'id', 'sequence', 'site',
  ])
  assert.deepEqual(target, registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT))
  assert.equal(Object.isFrozen(target), true)
  assert.equal('fingerprint' in target, false)
  assert.equal(JSON.stringify(target).includes(FINGERPRINT), false)
})

test('bulk policy targets project current group identity and revision', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)

  const initial = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
  assert.deepEqual(registry.assign(MEMBER, {
    targets: [{ id: DEVICE_ID, editVersion: initial.editVersion }],
    changes: { group: 'Alpha' },
  }), { updated: 1 })

  const { scopeRevision } = registry.me(MEMBER)
  const grouped = registry.consolePolicyTargets(MEMBER, scopeRevision).get(DEVICE_ID)
  const detail = registry.detail(MEMBER, DEVICE_ID).device
  assert.equal(grouped.groupId, detail.group.id)
  assert.equal(grouped.editVersion, detail.editVersion)
  assert.deepEqual(grouped, registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT))
  assert.notEqual(grouped.groupId, initial.groupId)
  assert.notEqual(grouped.editVersion, initial.editVersion)
})

test('bulk policy targets omit missing and suspended devices', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath, {
    devices: [
      { id: DEVICE_ID, name: 'Device A', site: SITE_ID, generation: 1, fingerprint: FINGERPRINT },
      { id: OTHER_DEVICE_ID, name: 'Device B', site: SITE_ID, generation: 1, fingerprint: OTHER_FINGERPRINT },
    ],
  }))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })

  let { scopeRevision } = registry.me(MEMBER)
  assert.equal(registry.consolePolicyTargets(MEMBER, scopeRevision).size, 0)
  report(registry)
  let targets = registry.consolePolicyTargets(MEMBER, scopeRevision)
  assert.deepEqual([...targets.keys()], [DEVICE_ID])

  const control = registry.detail(MEMBER, DEVICE_ID).device.reportControl
  registry.controlReport(MEMBER, DEVICE_ID, { action: 'suspend', revision: control.revision })
  const nextRevision = registry.me(MEMBER).scopeRevision
  assert.equal(registry.consolePolicyTargets(MEMBER, nextRevision).size, 0)

  const next = registry.detail(MEMBER, DEVICE_ID).device.reportControl
  registry.controlReport(MEMBER, DEVICE_ID, { action: 'resume', revision: next.revision })
  scopeRevision = registry.me(MEMBER).scopeRevision
  targets = registry.consolePolicyTargets(MEMBER, scopeRevision)
  assert.deepEqual([...targets.keys()], [DEVICE_ID])
})

test('bulk policy targets omit stale reports', t => {
  const start = Date.parse('2027-01-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)

  const { scopeRevision } = registry.me(MEMBER)
  assert.equal(registry.consolePolicyTargets(MEMBER, scopeRevision).get(DEVICE_ID).sequence, 1)
  t.mock.timers.tick(365 * 24 * 60 * 60 * 1000)
  assert.equal(registry.consolePolicyTargets(MEMBER, scopeRevision).size, 0)
})

test('bulk policy targets omit superseded and retired installations', t => {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  let registry = createRegistry(fixture(dbPath))
  try {
    report(registry)
    const previous = registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT)
    const previousRevision = registry.me(MEMBER).scopeRevision
    assert.equal(registry.consolePolicyTargets(MEMBER, previousRevision).get(DEVICE_ID).generation, 1)

    registry.close()
    registry = null
    registry = createRegistry(fixture(dbPath, { generation: 2, fingerprint: NEXT_FINGERPRINT }))
    const turnoverRevision = registry.me(MEMBER).scopeRevision
    assert.equal(registry.consolePolicyTargets(MEMBER, turnoverRevision).size, 0)
    report(registry, { generation: 2, fingerprint: NEXT_FINGERPRINT })
    const current = registry.consolePolicyTargets(MEMBER, turnoverRevision).get(DEVICE_ID)
    assert.equal(current.generation, 2)
    assert.notEqual(current.binding, previous.binding)

    registry.close()
    registry = null
    registry = createRegistry(fixture(dbPath, {
      devices: [{
        id: OTHER_DEVICE_ID, name: 'Device B', site: SITE_ID, generation: 1, fingerprint: OTHER_FINGERPRINT,
      }],
    }))
    const retiredRevision = registry.me(MEMBER).scopeRevision
    assert.equal(registry.consolePolicyTargets(MEMBER, retiredRevision).size, 0)
  } finally {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  }
})

test('rejects future or invalid saved report timestamps against the supplied asOf', t => {
  const start = Date.parse('2027-01-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-policy-'))
  const dbPath = join(directory, 'registry.sqlite')
  const registry = createRegistry(fixture(dbPath))
  t.after(() => {
    registry.close()
    rmSync(directory, { recursive: true, force: true })
  })
  report(registry)
  const { scopeRevision } = registry.me(MEMBER)
  function setReceivedAt(value) {
    const db = new DatabaseSync(dbPath)
    try {
      db.prepare('UPDATE installation SET received_at = ? WHERE id = ?').run(value, DEVICE_ID)
    } finally {
      db.close()
    }
  }
  function accepted() {
    assert.equal(registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT).sequence, 1)
    assert.equal(registry.consolePolicyTargets(MEMBER, scopeRevision).get(DEVICE_ID).sequence, 1)
  }
  function rejected() {
    assert.throws(() => registry.consolePolicyBinding(DEVICE_ID, 1, FINGERPRINT), forbidden)
    assert.equal(registry.consolePolicyTargets(MEMBER, scopeRevision).size, 0)
  }

  setReceivedAt('2027-01-01T00:00:00.000Z')
  accepted()
  setReceivedAt('2027-01-01T00:00:00.001Z')
  rejected()
  for (const invalid of [
    'not-a-date',
    '2027-01-01',
    '2027-01-01T00:00:00.000+00:00',
    '+275760-09-13T00:00:00.001Z',
  ]) {
    setReceivedAt(invalid)
    rejected()
  }
})
