import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createRegistry } from '../registry.mjs'

const sites = [{ id: 'north', label: 'North' }, { id: 'south', label: 'South' }]
const organization = { id: 'org', label: 'Organization' }
const admin = { id: 'admin', issuer: 'issuer', subject: 'a', label: 'Admin', role: 'admin', sites: [] }
const viewer = { id: 'viewer', issuer: 'issuer', subject: 'v', label: 'Viewer', role: 'viewer', sites: ['north'] }
const delegate = { id: 'delegate', issuer: 'issuer', subject: 'd', label: 'Delegate', role: 'viewer', sites: ['north', 'south'] }
const employee = { id: 'employee', issuer: 'issuer', subject: 'e1', label: 'Employee', role: 'viewer', sites: ['north'] }
const employeeTwo = { id: 'employee-two', issuer: 'issuer', subject: 'e2', label: 'Employee Two', role: 'viewer', sites: ['north'] }

function device(number, site = 'north') {
  return {
    id: `pc${number}`,
    name: `Desk ${number}`,
    site,
    generation: 1,
    fingerprint: number.toString(16).padStart(64, '0'),
  }
}

function installations() {
  return [device(1, 'north'), device(2, 'north'), device(3, 'south'), device(4, 'north')]
}

function members(overrides = {}) {
  return [admin, viewer, delegate, employee, employeeTwo].map(member => ({
    ...member,
    sites: [...member.sites],
    ...(overrides[member.id] ?? {}),
  }))
}

function fixture(t, initialOverrides = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-access-integration-'))
  const db = join(directory, 'registry.sqlite')
  let registry
  t.after(() => {
    registry?.close()
    rmSync(directory, { recursive: true, force: true })
  })
  function open(memberOverrides = {}) {
    registry?.close()
    registry = createRegistry({
      db,
      devices: installations(),
      members: members(memberOverrides),
      sites,
      organization,
      versionTargets: { linux: '2.0.0' },
    })
  }
  function report(installation) {
    assert.deepEqual(registry.report(installation.fingerprint, {
      id: installation.id,
      generation: installation.generation,
      sequence: 1,
      os: 'linux',
      version: '2.0.0',
    }), { accepted: true })
  }
  open(initialOverrides)
  for (const installation of installations()) report(installation)
  return {
    open,
    report,
    get registry() { return registry },
  }
}

function setAccess(registry, actor, target, { role, sites, devices, until, grants }) {
  const current = registry.consoleAuthority(target)
  assert.ok(current && Number.isInteger(current.version), 'current access profile has a version')
  return registry.consoleAccess(actor, 'access.set', {
    id: target.id,
    version: current.version,
    role,
    sites,
    devices,
    until,
    grants,
  }, Date.now())
}

function listItems(result) {
  assert.ok(Object.hasOwn(result, 'items'), 'list returns items')
  assert.ok(Array.isArray(result.items), 'items is an array')
  return result.items
}

function listIds(result) {
  return listItems(result).map(item => item.id).sort()
}

function forbidden(error) {
  return error.status === 403 && error.code === 'forbidden'
}

function notFound(error) {
  return error.status === 404 && error.code === 'not-found'
}

test('admin and viewer keep baseline authority while delegates stay scoped viewers', t => {
  const instance = fixture(t)
  const { registry } = instance
  const list = member => registry.list(member, new URLSearchParams())

  const adminBefore = registry.me(admin)
  const viewerBefore = registry.me(viewer)
  assert.equal(adminBefore.principal.role, 'admin')
  assert.deepEqual(adminBefore.permissions, { clients: true, organization: true })
  assert.equal('duty' in adminBefore, false)
  assert.equal(viewerBefore.principal.role, 'viewer')
  assert.deepEqual(viewerBefore.permissions, { clients: true, organization: false })
  assert.equal('duty' in viewerBefore, false)
  assert.deepEqual(listIds(list(admin)), ['pc1', 'pc2', 'pc3', 'pc4'])
  assert.deepEqual(listIds(list(viewer)), ['pc1', 'pc2', 'pc4'])
  assert.ok(registry.detail(viewer, 'pc1').device)
  assert.equal(registry.consoleDevice(viewer, 'pc1').id, 'pc1')

  const until = Date.now() + 60_000
  setAccess(registry, admin, delegate, {
    role: 'delegate',
    grants: ['reports'],
    sites: ['north'],
    devices: [],
    until,
  })

  const delegateMe = registry.me(delegate)
  assert.equal(delegateMe.principal.role, 'viewer')
  assert.deepEqual(delegateMe.permissions, { clients: true, organization: false })
  assert.equal(delegateMe.duty.role, 'delegate')
  assert.deepEqual(delegateMe.duty.grants, ['reports'])
  assert.deepEqual(delegateMe.duty.sites, ['north'])
  assert.equal(delegateMe.duty.until, until)
  assert.ok(delegateMe.duty.version > 0)
  assert.deepEqual(listIds(list(delegate)), ['pc1', 'pc2', 'pc4'])
  assert.ok(registry.detail(delegate, 'pc1').device)
  assert.equal(registry.consoleDevice(delegate, 'pc1').id, 'pc1')
  assert.throws(() => registry.detail(delegate, 'pc3'), notFound)
  assert.throws(() => registry.employeeDevices(delegate), forbidden)

  const adminAfter = registry.me(admin)
  const viewerAfter = registry.me(viewer)
  assert.deepEqual(adminAfter, adminBefore)
  assert.deepEqual(viewerAfter, viewerBefore)
  assert.deepEqual(listIds(list(viewer)), ['pc1', 'pc2', 'pc4'])
})

test('employees see only pinned live devices even when other devices share the site', t => {
  const instance = fixture(t)
  const { registry } = instance

  setAccess(registry, admin, employee, {
    role: 'employee',
    sites: ['north'],
    devices: [{ id: 'pc1', generation: 1 }],
    until: null,
    grants: [],
  })
  setAccess(registry, admin, employeeTwo, {
    role: 'employee',
    sites: ['north'],
    devices: [{ id: 'pc2', generation: 1 }],
    until: null,
    grants: [],
  })

  for (const [member, id, name] of [
    [employee, 'pc1', 'Desk 1'],
    [employeeTwo, 'pc2', 'Desk 2'],
  ]) {
    const me = registry.me(member)
    const authority = registry.consoleAuthority(member)
    assert.equal(me.principal.role, 'viewer')
    assert.deepEqual(me.permissions, { clients: false, organization: false })
    assert.deepEqual(me.scope.sites, [])
    assert.equal(me.duty.role, 'employee')
    assert.deepEqual(me.duty.devices, [id])
    assert.deepEqual(me.duty.sites, ['north'])
    assert.ok(me.duty.version > 0)
    assert.equal(me.duty.pendingRevocation, authority.pendingRevocation)

    assert.throws(() => registry.list(member, new URLSearchParams()), forbidden)
    assert.throws(() => registry.detail(member, id), forbidden)
    assert.throws(() => registry.consoleDevice(member, id), forbidden)

    const { items } = registry.employeeDevices(member)
    assert.deepEqual(items.map(item => item.id), [id])
    const [item] = items
    assert.deepEqual(item, {
      id,
      name,
      site: { id: 'north', label: 'North' },
      generation: 1,
      os: 'linux',
      version: '2.0.0',
      reportState: item.reportState,
      lastReportAt: item.lastReportAt,
    })
    assert.equal(typeof item.reportState, 'string')
    assert.equal(typeof item.lastReportAt, 'string')
    assert.equal(new Date(item.lastReportAt).toISOString(), item.lastReportAt)
    for (const key of ['fingerprint', 'binding', 'owner', 'history']) {
      assert.equal(key in item, false)
    }
    assert.deepEqual(Object.keys(item.site).sort(), ['id', 'label'])
  }

  for (const member of [admin, viewer, delegate]) {
    assert.throws(() => registry.employeeDevices(member), forbidden)
  }
})

test('employee device freshness follows current time rather than registry startup', t => {
  const start = Date.parse('2027-01-01T00:00:00.000Z')
  t.mock.timers.enable({ apis: ['Date'], now: start })
  const instance = fixture(t)
  const { registry } = instance
  setAccess(registry, admin, employee, {
    role: 'employee',
    sites: ['north'],
    devices: [{ id: 'pc1', generation: 1 }],
    until: null,
    grants: [],
  })
  const fresh = registry.employeeDevices(employee).items[0]
  assert.deepEqual({
    id: fresh.id,
    lastReportAt: fresh.lastReportAt,
    reportState: fresh.reportState,
  }, {
    id: 'pc1',
    lastReportAt: new Date(start).toISOString(),
    reportState: registry.detail(admin, 'pc1').device.reportState,
  })

  t.mock.timers.tick(365 * 24 * 60 * 60 * 1000)
  const aged = registry.employeeDevices(employee).items[0]
  assert.equal(aged.lastReportAt, fresh.lastReportAt)
  assert.equal(aged.reportState, registry.detail(admin, 'pc1').device.reportState)
  assert.notEqual(aged.reportState, fresh.reportState, 'elapsed time makes the old report stale')
})

test('delegates without the reports grant have no device or client authority', t => {
  const instance = fixture(t)
  const { registry } = instance

  setAccess(registry, admin, delegate, {
    role: 'delegate',
    sites: ['north', 'south'],
    devices: [],
    until: Date.now() + 60_000,
    grants: [],
  })

  const me = registry.me(delegate)
  const authority = registry.consoleAuthority(delegate)
  assert.equal(me.principal.role, 'viewer')
  assert.deepEqual(me.permissions, { clients: false, organization: false })
  assert.equal(me.duty.role, 'delegate')
  assert.deepEqual(me.duty.grants, [])
  assert.deepEqual(me.duty.sites, ['north', 'south'])
  assert.ok(me.duty.version > 0)
  assert.equal(me.duty.pendingRevocation, authority.pendingRevocation)
  assert.deepEqual(me.scope.sites, [])
  assert.deepEqual(listIds(registry.list(delegate, new URLSearchParams())), [])
  assert.throws(() => registry.detail(delegate, 'pc1'), notFound)
  assert.throws(() => registry.consoleDevice(delegate, 'pc1'), notFound)
  assert.throws(() => registry.employeeDevices(delegate), forbidden)
})

test('changed identity disables persisted access until explicitly reauthorized', t => {
  const instance = fixture(t)
  setAccess(instance.registry, admin, employee, {
    role: 'employee',
    sites: ['north'],
    devices: [{ id: 'pc1', generation: 1 }],
    until: null,
    grants: [],
  })
  assert.deepEqual(instance.registry.employeeDevices(employee).items.map(item => item.id), ['pc1'])

  instance.open({ employee: { subject: 'e1-rotated' } })
  const rotated = { ...employee, subject: 'e1-rotated' }
  assert.equal(instance.registry.consoleAuthority(rotated).role, 'disabled')
  assert.throws(() => instance.registry.me(rotated), error => error.status === 403)
  assert.throws(() => instance.registry.employeeDevices(rotated), error => error.status === 403)
  assert.throws(() => instance.registry.employeeDevices(employee), error => error.status === 403)

  setAccess(instance.registry, admin, rotated, {
    role: 'employee',
    sites: ['north'],
    devices: [{ id: 'pc1', generation: 1 }],
    until: null,
    grants: [],
  })
  const me = instance.registry.me(rotated)
  assert.equal(me.principal.role, 'viewer')
  assert.equal(me.duty.role, 'employee')
  assert.deepEqual(instance.registry.employeeDevices(rotated).items.map(item => item.id), ['pc1'])
})

test('startup reconciles a configured admin while a disabled viewer stays denied', t => {
  const instance = fixture(t)
  setAccess(instance.registry, admin, viewer, {
    role: 'viewer',
    sites: ['north'],
    devices: [],
    until: null,
    grants: [],
  })

  instance.open({ viewer: { subject: 'v-rotated' } })
  const rotated = { ...viewer, subject: 'v-rotated' }
  assert.equal(instance.registry.consoleAuthority(rotated).role, 'disabled')
  assert.equal(instance.registry.me(admin).principal.role, 'admin')
  assert.deepEqual(listIds(instance.registry.list(admin, new URLSearchParams())), ['pc1', 'pc2', 'pc3', 'pc4'])
  assert.throws(() => instance.registry.me(rotated), error => error.status === 403)
  assert.throws(() => instance.registry.me(viewer), error => error.status === 403)

  const page = instance.registry.memberScopes(admin, new URLSearchParams())
  const listed = new Map(listItems(page).map(item => [item.id, item]))
  assert.equal(listed.get('admin').siteIds, null)
  assert.deepEqual(listed.get('viewer').siteIds, [])
})

test('member scopes lists disabled and expired members with empty sites', async t => {
  const instance = fixture(t)
  setAccess(instance.registry, admin, employee, {
    role: 'employee',
    sites: ['north'],
    devices: [{ id: 'pc1', generation: 1 }],
    until: null,
    grants: [],
  })
  instance.open({ employee: { subject: 'e1-rotated' } })
  const rotatedEmployee = { ...employee, subject: 'e1-rotated' }
  assert.equal(instance.registry.consoleAuthority(rotatedEmployee).role, 'disabled')

  setAccess(instance.registry, admin, delegate, {
    role: 'delegate',
    sites: ['north'],
    devices: [],
    until: Date.now() + 100,
    grants: ['reports'],
  })
  await new Promise(resolve => setTimeout(resolve, 250))
  assert.throws(() => instance.registry.me(delegate), error => error.status === 403)
  assert.throws(() => instance.registry.me(rotatedEmployee), error => error.status === 403)

  const page = instance.registry.memberScopes(admin, new URLSearchParams())
  const listed = new Map(listItems(page).map(item => [item.id, item]))
  assert.deepEqual([...listed.keys()].sort(), ['admin', 'delegate', 'employee', 'employee-two', 'viewer'])
  assert.equal(listed.get('admin').siteIds, null)
  assert.deepEqual(listed.get('viewer').siteIds, ['north'])
  assert.deepEqual(listed.get('employee-two').siteIds, ['north'])
  assert.deepEqual(listed.get('employee').siteIds, [])
  assert.deepEqual(listed.get('delegate').siteIds, [])
})
