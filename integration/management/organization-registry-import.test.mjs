import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import test from 'node:test'
import { createRegistry } from './registry.mjs'

const viewer = {
  id: 'viewer', role: 'viewer', label: 'Viewer',
  issuer: 'https://localhost:9445', subject: 'viewer', sites: ['s1'],
}
const device = { id: 'pc1', site: 's1', fingerprint: 'a'.repeat(64), generation: 1, name: 'Office' }
const otherDevice = { ...device, id: 'pc2', site: 's2', fingerprint: 'b'.repeat(64) }
const report = { id: device.id, generation: device.generation, sequence: 4, os: 'linux', version: '1.2.3' }
const mismatch = { status: 400, code: 'organization-mismatch' }

function config(t) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-registry-import-'))
  t.after(() => rmSync(directory, { recursive: true, force: true }))
  return {
    db: join(directory, 'registry.sqlite'),
    organization: { id: 'original', label: 'Original' },
    sites: [{ id: 's1', label: 'First' }, { id: 's2', label: 'Second' }],
    members: [viewer],
    devices: [device, otherDevice],
  }
}

function snapshot(path) {
  const db = new DatabaseSync(path, { readOnly: true })
  try {
    return {
      organizationSchema: db.prepare("SELECT sql FROM sqlite_schema WHERE name = 'organization'").get(),
      organizations: db.prepare('SELECT * FROM organization ORDER BY singleton, id').all(),
      installations: db.prepare('SELECT * FROM installation ORDER BY id').all(),
      certificates: db.prepare('SELECT * FROM used_certificate ORDER BY fingerprint').all(),
    }
  } finally {
    db.close()
  }
}

function reportedStatus(registry) {
  const { site, os, version, lastReportAt, reportState } = registry.detail(viewer, device.id).device
  assert.deepEqual(registry.list(viewer, new URLSearchParams()).items.map(row => row.id), [device.id])
  return { site, os, version, lastReportAt, reportState }
}

test('direct registry accepts legacy single-organization config and reports a scoped device', t => {
  const registry = createRegistry(config(t))
  t.after(() => registry.close())
  assert.equal(registry.me(viewer).organization.id, 'original')
  assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
  const status = reportedStatus(registry)
  assert.equal(status.reportState, 'normal')
  assert.equal(status.version, report.version)
  assert.ok(status.lastReportAt)
})

test('direct registry accepts an id-only organization and unrelated extension fields', t => {
  const settings = config(t)
  const registry = createRegistry({
    ...settings,
    extension: { enabled: true },
    organization: { id: settings.organization.id, extension: 'metadata' },
    sites: settings.sites.map(site => ({ ...site, extension: 'metadata' })),
    members: settings.members.map(member => ({ ...member, extension: 'metadata' })),
    devices: settings.devices.map(row => ({ ...row, extension: 'metadata' })),
  })
  t.after(() => registry.close())
  assert.equal(registry.me(viewer).organization.id, settings.organization.id)
  assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
  assert.equal(reportedStatus(registry).reportState, 'normal')
})

const foreign = { id: 'foreign', label: 'Foreign' }
const invalidImports = [
  ['root organizations list', settings => ({ ...settings, organizations: [settings.organization, foreign] })],
  ['nested organizations list', settings => ({
    ...settings, organization: { ...settings.organization, organizations: [foreign] },
  })],
  ['foreign config organizationId', settings => ({ ...settings, organizationId: foreign.id })],
  ...['sites', 'members', 'devices'].map(key => [
    `foreign ${key} organizationId`,
    settings => ({
      ...settings, [key]: settings[key].map((row, index) => index === 0 ? { ...row, organizationId: foreign.id } : row),
    }),
  ]),
]

for (const [label, invalidate] of invalidImports) {
  test(`direct registry rejects ${label} before creating the database`, t => {
    const settings = config(t)
    assert.throws(() => createRegistry(invalidate(settings)).close(), mismatch)
    assert.equal(existsSync(settings.db), false)
  })
}

for (const [label, invalidate] of [
  ...invalidImports,
  ['different config organization', settings => ({ ...settings, organization: foreign })],
]) {
  test(`direct registry rejects ${label} and preserves an existing registry`, t => {
    const settings = config(t)
    const registry = createRegistry(settings)
    let status
    try {
      assert.deepEqual(registry.report(device.fingerprint, report), { accepted: true })
      status = reportedStatus(registry)
      assert.equal(status.reportState, 'normal')
    } finally {
      registry.close()
    }
    const before = snapshot(settings.db)
    assert.equal(before.installations.find(row => row.id === device.id).generation, device.generation)
    const replacement = { ...device, generation: 2, fingerprint: 'c'.repeat(64) }
    assert.throws(() => createRegistry(invalidate({ ...settings, devices: [replacement, otherDevice] })).close(),
      mismatch)
    assert.deepEqual(snapshot(settings.db), before)

    const reopened = createRegistry(settings)
    try {
      assert.deepEqual(reportedStatus(reopened), status)
      assert.deepEqual(snapshot(settings.db), before)
    } finally {
      reopened.close()
    }
  })
}

test('direct registry refuses duplicate persisted organization rows without rewriting them', t => {
  const settings = config(t)
  createRegistry(settings).close()
  const db = new DatabaseSync(settings.db)
  try {
    db.exec(`
      DROP TABLE organization;
      CREATE TABLE organization (singleton INTEGER, id TEXT NOT NULL) STRICT;
      INSERT INTO organization VALUES (1, 'original'), (1, 'original');
    `)
  } finally {
    db.close()
  }
  const before = snapshot(settings.db)
  assert.equal(before.organizations.length, 2)
  assert.throws(() => createRegistry(settings).close(), mismatch)
  assert.deepEqual(snapshot(settings.db), before)
})
