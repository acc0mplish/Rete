import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createOrganizationConsole } from './organization/console.mjs'
import { createOrganizationDirectory } from './organization/directory.mjs'
import { summarizeReportedPage } from './organization/fleet-summary.mjs'

const organizationId = 'example-org'
const issuer = 'fixture-issuer'
const now = 1_800_000_000_000
const request = Object.freeze({ role: 'admin', mfa: true })
const failure = status => ({ status })
const emptyCounts = {
  normal: 0,
  delayed: 0,
  'long-unreported': 0,
  'never-reported': 0,
  suspended: 0,
  unavailable: 0,
  unknown: 0,
}
const deviceSpecs = [
  ['pc1', 'Alpha', 's1', 'normal'],
  ['pc2', 'Beta', 's1', 'delayed'],
  ['pc3', 'Gamma', 's1', 'long-unreported'],
  ['pc4', 'Delta', 's1', 'never-reported'],
  ['pc5', 'Epsilon', 's1', 'suspended'],
  ['pc6', 'Zeta', 's1', 'unavailable'],
  ['pc7', 'Outside', 's2', 'normal'],
]
const reportAt = new Date(now - 60_000).toISOString()

function reportPatch(state) {
  if (state === 'suspended') {
    return { reportState: 'normal', suspended: true, lastReportAt: reportAt, os: 'linux', version: '1.2.3' }
  }
  if (state === 'never-reported') {
    return { reportState: state, suspended: false, lastReportAt: null, os: 'unknown', version: '1.2.3' }
  }
  if (state === 'unavailable') {
    return { reportState: 'pending', suspended: false, lastReportAt: reportAt, os: 'linux', version: '1.2.3' }
  }
  const age = state === 'delayed' ? 180_001 : state === 'long-unreported' ? 900_001 : 10_000
  return {
    reportState: state, suspended: false,
    lastReportAt: new Date(now - age).toISOString(), os: 'linux', version: '1.2.3',
  }
}

function setup(t, { adminPermissions = ['member.read', 'device.read', 'export'] } = {}) {
  const clock = () => now
  const members = [
    { id: 'admin', issuer, subject: 'admin-subject', label: 'Operator', role: 'admin', sites: ['s1'] },
    { id: 'viewer', issuer, subject: 'viewer-subject', label: 'Observer', role: 'viewer', sites: ['s1'] },
    { id: 'hidden', issuer, subject: 'hidden-subject', label: 'Outside', role: 'viewer', sites: ['s2'] },
  ]
  const devices = deviceSpecs.map(([id, name, site], index) => ({
    id, name, site, generation: 1, fingerprint: String(index + 1).repeat(64),
  }))
  const baseRegistry = createRegistry({
    db: ':memory:',
    organization: { id: organizationId, label: 'Synthetic' },
    sites: [{ id: 's1', label: 'North' }, { id: 's2', label: 'South' }],
    members,
    devices,
  })
  t.after(() => baseRegistry.close())
  const inventoryRows = devices.map(({ id, site, generation }) => {
    const { editVersion } = baseRegistry.detail(members[0], id).device
    baseRegistry.assign(members[0], {
      targets: [{ id, editVersion }], changes: { group: `Group ${id}` },
    })
    const groupId = baseRegistry.detail(members[0], id).device.group.id
    return Object.freeze({ id, siteId: site, groupId, generation })
  })
  const patches = Object.fromEntries(deviceSpecs.map(([id, , , state]) => [id, reportPatch(state)]))
  const registry = {
    detail(actor, id) {
      const detail = baseRegistry.detail(actor, id)
      const patch = patches[id]
      if (!patch) return detail
      const { suspended, ...fields } = patch
      const device = { ...detail.device, ...fields, collectionOutage: null }
      if (suspended !== undefined) {
        device.reportControl = { ...detail.device.reportControl, suspended }
      }
      return { ...detail, device }
    },
  }
  const groupsForSite = siteId => [...new Set(inventoryRows
    .filter(row => row.siteId === siteId).map(row => row.groupId))]
  const accounts = members.map((member, index) => ({
    ...member,
    organizationId,
    source: 'oidc',
    enabled: true,
    groups: groupsForSite(member.sites[0]),
    permissions: index === 0 ? adminPermissions : ['device.read', 'session.run'],
  }))
  const directory = createOrganizationDirectory({ organizationId, accounts, clock })
  directory.syncOidc({
    organizationId, issuer, at: now - 1000,
    records: accounts.map(({ subject }) => ({ subject, active: true })),
  })
  let login = { issuer, subject: members[0].subject, mfa: true, sessionRevision: 'login-1' }
  let onInventory
  let currentInventory = inventoryRows
  let authenticateNext
  const authenticate = async req => {
    if (req !== request) return null
    const hook = authenticateNext
    authenticateNext = undefined
    if (hook) await hook()
    return login
  }
  const console = createOrganizationConsole({
    organizationId, directory, authenticate, registry, clock,
    inventory() {
      onInventory?.()
      return currentInventory
    },
  })
  return {
    console,
    inventoryRows,
    setLogin: value => { login = value },
    setInventory: rows => { currentInventory = rows },
    onRead: callback => { onInventory = callback },
    delayLogin: hook => { authenticateNext = hook },
  }
}

test('reportedSummary counts only the returned scoped page without device identity', async t => {
  const fixture = setup(t)
  const session = await fixture.console.open(request)
  const summary = await fixture.console.reportedSummary(session, '')
  assert.deepEqual(summary, {
    scope: 'page',
    rowCount: 6,
    counts: {
      normal: 1,
      delayed: 1,
      'long-unreported': 1,
      'never-reported': 1,
      suspended: 1,
      unavailable: 1,
      unknown: 0,
    },
  })
  assert.ok(Object.isFrozen(summary) && Object.isFrozen(summary.counts))
  const text = JSON.stringify(summary)
  for (const privateValue of ['pc1', 'Alpha', 'linux', '1.2.3', 's1', 's2', 'Outside', reportAt]) {
    assert.ok(!text.includes(privateValue), `summary leaked ${privateValue}`)
  }

  assert.deepEqual(await fixture.console.reportedSummary(session, 'Alpha'), {
    scope: 'page',
    rowCount: 1,
    counts: { ...emptyCounts, normal: 1 },
  })
  assert.deepEqual(await fixture.console.reportedSummary(session, 'Beta'), {
    scope: 'page',
    rowCount: 1,
    counts: { ...emptyCounts, delayed: 1 },
  })
  assert.deepEqual(await fixture.console.reportedSummary(session, 'Outside'), {
    scope: 'page',
    rowCount: 0,
    counts: { ...emptyCounts },
  })
})

test('reportedSummary requires device.read', async t => {
  const fixture = setup(t, { adminPermissions: ['member.read', 'export'] })
  const session = await fixture.console.open(request)
  await assert.rejects(fixture.console.reportedSummary(session, ''), failure(403))
})

test('reportedSummary fails closed when login or inventory changes during revalidation', async t => {
  const changed = setup(t)
  const session = await changed.console.open(request)
  changed.onRead(() => changed.delayLogin(() => {
    changed.onRead(undefined)
    changed.setInventory(changed.inventoryRows.slice(1))
  }))
  await assert.rejects(changed.console.reportedSummary(session, ''), {
    code: 'organization-scope-changed',
  })

  const revoked = setup(t)
  const other = await revoked.console.open(request)
  revoked.onRead(() => revoked.delayLogin(() => revoked.setLogin(null)))
  await assert.rejects(revoked.console.reportedSummary(other, ''), failure(401))
})

test('summary maps non-enum and missing report states to the unknown bucket', () => {
  const summary = summarizeReportedPage([
    { id: 'hidden-id', report: { state: 'normal' } },
    { report: { state: 'future-state' } },
    { report: { state: 'unknown' } },
    { report: null },
    {},
  ])
  assert.deepEqual(summary, {
    scope: 'page',
    rowCount: 5,
    counts: { ...emptyCounts, normal: 1, unknown: 4 },
  })
  assert.ok(Object.isFrozen(summary) && Object.isFrozen(summary.counts))
})
