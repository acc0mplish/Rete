import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { validateConfig } from './server/config.mjs'

const path = resolve('unused')
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const northAdmin = { ...admin, id: 'north-admin', subject: 'n', label: 'North Admin', sites: ['north'] }
const viewer = { ...admin, id: 'viewer', subject: 'v', label: 'Viewer', role: 'viewer', sites: ['north'] }
const allViewer = { ...viewer, id: 'all-viewer', subject: 'av', label: 'All Viewer', sites: [] }

function installation(number, site = 'north', department, includeDepartment = department !== undefined) {
  return {
    id: `pc${number}`,
    name: `Desk ${number}`,
    site,
    generation: 1,
    fingerprint: number.toString(16).padStart(64, '0'),
    ...(includeDepartment ? { department } : {}),
  }
}

function configFor(devices) {
  return {
    origin: 'https://console.localhost:9443',
    reportPort: 9444,
    tls: { cert: path, key: path, deviceCa: path },
    db: path,
    ui: path,
    oidc: { issuer: 'https://login.example.org', ca: path, clientId: 'console', clientSecret: 'fixture' },
    organization: { id: 'org', label: 'Organization' },
    sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    members: [],
    devices,
  }
}

function registryFixture(t, devices) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-department-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  registry = createRegistry({
    db,
    devices,
    members: [admin, northAdmin, viewer, allViewer],
    sites: [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }],
    organization: { id: 'org', label: 'Organization' },
    plannedAssets: [],
  }, {})
  return registry
}

function rowMap(page) {
  return new Map(page.items.map(row => [row.id, row]))
}

test('optional device departments accept repeated ids with matching labels', () => {
  const baseline = validateConfig(configFor([]))
  const support = { id: 'support', label: 'Support' }
  const repeated = configFor([
    installation(1, 'north', support),
    installation(2, 'north', { ...support }),
    installation(3),
  ])
  const repeatedSnapshot = structuredClone(repeated)
  assert.doesNotThrow(() => validateConfig(repeated))
  assert.deepEqual(repeated, repeatedSnapshot)
  assert.deepEqual(validateConfig(repeated), baseline)
  assert.doesNotThrow(() => validateConfig(configFor([installation(4)])))
  const longest = { id: 'support', label: 'x'.repeat(96) }
  const longestConfig = configFor([installation(5, 'north', longest)])
  const longestSnapshot = structuredClone(longestConfig)
  assert.doesNotThrow(() => validateConfig(longestConfig))
  assert.deepEqual(longestConfig, longestSnapshot)
  assert.deepEqual(validateConfig(longestConfig), baseline)
})

test('device departments reject malformed objects, reserved ids, invalid labels, and extras', () => {
  const baseline = validateConfig(configFor([]))
  const valid = { id: 'support', label: 'Support' }
  const validConfig = configFor([installation(1, 'north', valid)])
  const validSnapshot = structuredClone(validConfig)
  assert.doesNotThrow(() => validateConfig(validConfig))
  assert.deepEqual(validConfig, validSnapshot)
  assert.deepEqual(validateConfig(validConfig), baseline)
  const invalid = [
    null, [], 'support', {}, { id: 'support' }, { label: 'Support' },
    { id: 'unassigned', label: 'Unassigned' },
    { id: '', label: 'Support' },
    { id: 'two words', label: 'Support' },
    { id: 'bad/id', label: 'Support' },
    { id: ' support', label: 'Support' },
    { id: 7, label: 'Support' },
    { id: null, label: 'Support' },
    { id: 'support', label: '' },
    { id: 'support', label: '   ' },
    { id: 'support', label: ' Support' },
    { id: 'support', label: 'Support ' },
    { id: 'support', label: 42 },
    { id: 'support', label: null },
    { id: 'support', label: 'a'.repeat(97) },
    { id: 'support', label: 'Sales\nTeam' },
    { id: 'support', label: 'Sales\tTeam' },
    { id: 'support', label: 'Sales\u0000Team' },
    { ...valid, extra: true },
    { ...valid, extra: undefined },
    { ...valid, [Symbol('extra')]: true },
    Object.create(valid),
  ]
  for (const department of invalid) {
    assert.throws(
      () => validateConfig(configFor([installation(1, 'north', department)])),
      Error,
      `expected rejection for ${String(department)}`,
    )
  }
})

test('device departments reject conflicting labels for the same id across the config', () => {
  const baseline = validateConfig(configFor([]))
  const support = { id: 'support', label: 'Support' }
  const sales = { id: 'sales', label: 'Sales' }
  const distinct = configFor([
    installation(1, 'north', support),
    installation(2, 'north', { ...support }),
    installation(3, 'south', sales),
  ])
  const distinctSnapshot = structuredClone(distinct)
  assert.doesNotThrow(() => validateConfig(distinct))
  assert.deepEqual(distinct, distinctSnapshot)
  assert.deepEqual(validateConfig(distinct), baseline)
  assert.throws(() => validateConfig(configFor([
    installation(1, 'north', support),
    installation(2, 'north', { id: 'support', label: 'Customer Care' }),
  ])), Error)
  assert.throws(() => validateConfig(configFor([
    installation(1, 'north', support),
    installation(2, 'south', { id: 'support', label: 'Customer Care' }),
  ])), Error)
})

test('device lists project configured departments only to admins, never viewers, and never from groups', t => {
  const support = { id: 'support', label: 'Support' }
  const sales = { id: 'sales', label: 'Sales' }
  const registry = registryFixture(t, [
    installation(1, 'north', support),
    installation(2, 'north'),
    installation(3, 'south', sales),
  ])

  // Configured admins see every site regardless of their configured sites list.
  for (const member of [admin, northAdmin]) {
    const listedPage = registry.list(member, new URLSearchParams())
    const listed = rowMap(listedPage)
    assert.deepEqual(listedPage.items.map(row => row.id), ['pc1', 'pc2', 'pc3'], member.id)
    assert.deepEqual(listed.get('pc1')?.department, support, member.id)
    assert.equal(Object.hasOwn(listed.get('pc1'), 'department'), true, member.id)
    assert.deepEqual(listed.get('pc3').department, sales, member.id)
    assert.equal(Object.hasOwn(listed.get('pc2'), 'department'), false, member.id)
  }

  const filteredPage = registry.list(admin, new URLSearchParams({ site: 'north' }))
  const filtered = rowMap(filteredPage)
  assert.deepEqual(filteredPage.items.map(row => row.id), ['pc1', 'pc2'])
  assert.deepEqual(filtered.get('pc1')?.department, support)
  assert.equal(Object.hasOwn(filtered.get('pc1'), 'department'), true)
  assert.equal(Object.hasOwn(filtered.get('pc2'), 'department'), false)

  const viewedPage = registry.list(viewer, new URLSearchParams())
  const viewed = rowMap(viewedPage)
  assert.deepEqual(viewedPage.items.map(row => row.id), ['pc1', 'pc2'])
  assert.equal(viewed.has('pc1'), true)
  for (const row of viewedPage.items) {
    assert.equal(row.site.id, 'north')
    assert.equal(Object.hasOwn(row, 'department'), false, `viewer:${row.id}`)
  }

  const emptyPage = registry.list(allViewer, new URLSearchParams())
  assert.deepEqual(emptyPage.items, [])
  assert.equal(emptyPage.total, 0)

  const editVersion = id => registry.detail(admin, id).device.editVersion
  registry.assign(admin, { targets: [{ id: 'pc2', editVersion: editVersion('pc2') }], changes: { group: 'Support' } })
  registry.assign(admin, { targets: [{ id: 'pc1', editVersion: editVersion('pc1') }], changes: { group: 'Sales' } })
  assert.equal(typeof registry.detail(admin, 'pc2').device.group.id, 'string')

  const grouped = rowMap(registry.list(admin, new URLSearchParams()))
  assert.equal(Object.hasOwn(grouped.get('pc2'), 'department'), false)
  assert.deepEqual(grouped.get('pc1')?.department, support)

  const groupedView = registry.list(viewer, new URLSearchParams())
  assert.deepEqual(groupedView.items.map(row => row.id), ['pc1', 'pc2'])
  for (const row of groupedView.items) {
    assert.equal(Object.hasOwn(row, 'department'), false, `grouped-viewer:${row.id}`)
  }
})
