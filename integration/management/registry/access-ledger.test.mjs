import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdtempSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createAccessLedger } from './access-ledger.mjs'

const ADMIN = { id: 'admin1', issuer: 'idp', subject: 'admin-sub' }
const VIEWER = { id: 'viewer1', issuer: 'idp', subject: 'viewer-sub' }
const EMPLOYEE = { id: 'emp1', issuer: 'idp', subject: 'emp-sub' }

const baseMembers = () => [
  { id: 'admin1', label: 'Admin One', role: 'admin', sites: [], issuer: 'idp', subject: 'admin-sub', email: 'admin@example.com' },
  { id: 'admin2', label: 'Admin Two', role: 'admin', sites: ['site-a'], issuer: 'idp', subject: 'admin2-sub' },
  { id: 'viewer1', label: 'Viewer One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'viewer-sub', email: 'viewer@example.com', team: 'Ops' },
  { id: 'emp1', label: 'Employee One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'emp-sub' },
]

const baseSites = () => [
  { id: 'site-a', label: 'Site A' },
  { id: 'site-b', label: 'Site B' },
  { id: 'site-c', label: 'Site C' },
]

const baseDevices = () => new Map([
  ['dev-a1', { id: 'dev-a1', name: 'Reception', site: 'site-a', generation: 1, fingerprint: 'fp-a1' }],
  ['dev-b1', { id: 'dev-b1', name: 'Lab', site: 'site-b', generation: 1, fingerprint: 'fp-b1' }],
])

const baseActive = () => [
  { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1', fingerprint: 'fp-a1' },
  { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
]

function setup(overrides = {}) {
  const members = overrides.members ?? baseMembers()
  const sites = overrides.sites ?? baseSites()
  const devices = overrides.devices ?? baseDevices()
  let active = overrides.activeRows ?? baseActive()
  const db = overrides.db ?? new DatabaseSync(':memory:')
  const makeLedger = (options = {}) => createAccessLedger({
    db,
    organizationId: 'org-1',
    members: options.members ?? members,
    sites: options.sites ?? sites,
    devices: options.devices ?? devices,
    readActive: options.readActive ?? (() => active),
  })
  return {
    db,
    members,
    sites,
    devices,
    ledger: makeLedger(),
    makeLedger,
    setActive(rows) { active = rows },
    getActive() { return active },
  }
}

function memberEntry(list, id) {
  return list.members.find(member => member.id === id)
}

function isError(status, code) {
  return error => error.status === status && error.code === code
}

test('configured admins and untouched viewers resolve from configuration', () => {
  const fixture = setup()
  const { ledger } = fixture

  assert.deepEqual(ledger.resolve(ADMIN), {
    role: 'admin',
    sites: ['site-a', 'site-b', 'site-c'],
    devices: [],
    grants: [],
    version: 0,
    until: null,
    pendingRevocation: false,
  })
  const viewer = ledger.resolve(VIEWER)
  assert.deepEqual(viewer, {
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    grants: [],
    version: 0,
    until: null,
    pendingRevocation: false,
  })
  assert.deepEqual(ledger.execute(ADMIN, 'access.self', {}), {
    ...ledger.resolve(ADMIN),
  })
  assert.deepEqual(ledger.execute(VIEWER, 'access.self', undefined), viewer)

  const list = ledger.execute(ADMIN, 'access.list', {})
  assert.deepEqual(list.sites, [
    { id: 'site-a', label: 'Site A' },
    { id: 'site-b', label: 'Site B' },
    { id: 'site-c', label: 'Site C' },
  ])
  assert.deepEqual(list.devices, [
    { id: 'dev-a1', name: 'Reception', site: 'site-a', generation: 1 },
    { id: 'dev-b1', name: 'Lab', site: 'site-b', generation: 1 },
  ])
  assert.deepEqual(memberEntry(list, 'viewer1'), {
    id: 'viewer1',
    label: 'Viewer One',
    email: 'viewer@example.com',
    team: 'Ops',
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    version: 0,
    grants: [],
    pendingRevocation: false,
    configuredSites: ['site-a', 'site-b'],
  })
  assert.deepEqual(memberEntry(list, 'admin1').configuredSites, ['site-a', 'site-b', 'site-c'])
  assert.equal(memberEntry(list, 'admin1').email, 'admin@example.com')
  assert.equal(memberEntry(list, 'admin1').team, null)

  const exposed = JSON.stringify(list)
  for (const secret of ['idp', 'viewer-sub', 'fp-a1', 'bind-a1', 'issuer', 'subject', 'fingerprint', 'binding']) {
    assert.equal(exposed.includes(secret), false)
  }
})

test('viewer restriction takes effect immediately, audits durably, and enforces versions', () => {
  const fixture = setup()
  const { db, ledger } = fixture

  const listed = ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  })
  const viewerLossAt = db.prepare(`
    SELECT at FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND version = ?
  `).get('org-1', 'viewer1', 1).at
  assert.deepEqual(memberEntry(listed, 'viewer1'), {
    id: 'viewer1',
    label: 'Viewer One',
    email: 'viewer@example.com',
    team: 'Ops',
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    version: 1,
    grants: [],
    pendingRevocation: true,
    configuredSites: ['site-a', 'site-b'],
    revocationEvents: [{
      at: viewerLossAt,
      version: 1,
      cause: 'assignment-change',
      siteCount: 1,
      deviceCount: 0,
      grantCount: 0,
    }],
  })
  assert.deepEqual(ledger.resolve(VIEWER), {
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    grants: [],
    version: 1,
    until: null,
    pendingRevocation: true,
  })
  assert.equal(ledger.execute(VIEWER, 'access.self', {}).version, 1)

  assert.throws(() => ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }), isError(409, 'access-version-conflict'))

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 1)
  const reopened = fixture.makeLedger()
  assert.deepEqual(reopened.resolve(VIEWER), ledger.resolve(VIEWER))
  assert.deepEqual(memberEntry(reopened.execute(ADMIN, 'access.list', {}), 'viewer1'), memberEntry(listed, 'viewer1'))

  const disabled = reopened.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'disabled',
    sites: [],
    devices: [],
    until: null,
    grants: [],
  })
  const disabledLossAt = db.prepare(`
    SELECT at FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND version = ?
  `).get('org-1', 'viewer1', 2).at
  assert.deepEqual(memberEntry(disabled, 'viewer1'), {
    id: 'viewer1',
    label: 'Viewer One',
    email: 'viewer@example.com',
    team: 'Ops',
    role: 'disabled',
    sites: [],
    devices: [],
    until: null,
    version: 2,
    grants: [],
    pendingRevocation: true,
    configuredSites: ['site-a', 'site-b'],
    revocationEvents: [{
      at: disabledLossAt,
      version: 2,
      cause: 'assignment-change',
      siteCount: 1,
      deviceCount: 0,
      grantCount: 0,
    }],
  })
  assert.deepEqual(reopened.resolve(VIEWER), {
    role: 'disabled',
    sites: [],
    devices: [],
    grants: [],
    version: 2,
    until: null,
    pendingRevocation: true,
  })
  assert.equal(reopened.execute(VIEWER, 'access.self', {}).role, 'disabled')
  assert.throws(() => reopened.execute(VIEWER, 'access.list', {}), isError(403, 'access-denied'))
  assert.throws(() => reopened.execute(VIEWER, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }), isError(403, 'access-denied'))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 2)
})

test('set rejects self changes, original admins, elevation, duplicates, and unknown fields', () => {
  const fixture = setup()
  const { ledger } = fixture
  const valid = {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }

  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, id: 'admin2' }),
    isError(403, 'access-admin-immutable'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, id: 'admin1', sites: [] }),
    isError(403, 'access-self-change'))
  assert.throws(() => ledger.execute(VIEWER, 'access.list', {}), isError(403, 'access-denied'))
  assert.throws(() => ledger.execute(VIEWER, 'access.set', valid), isError(403, 'access-denied'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, role: 'admin' }),
    isError(400, 'invalid-access-payload'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, sites: ['site-c'] }),
    isError(400, 'invalid-access-scope'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, sites: ['site-a', 'site-a'] }),
    isError(400, 'invalid-access-scope'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, extra: true }),
    isError(400, 'invalid-access-payload'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...valid, id: 'missing' }),
    isError(404, 'access-member-not-found'))
  assert.throws(() => ledger.execute(ADMIN, 'access.list', { extra: true }),
    isError(400, 'invalid-access-payload'))
  assert.throws(() => ledger.execute(ADMIN, 'access.unknown', {}), isError(400, 'invalid-access-action'))

  const untouched = ledger.resolve(VIEWER)
  assert.equal(untouched.version, 0)
  assert.equal(untouched.role, 'viewer')
  assert.deepEqual(untouched.sites, ['site-a', 'site-b'])
})

test('delegate grants are limited and expiry fails closed', () => {
  const fixture = setup()
  const { ledger } = fixture
  const now = 1_000_000
  const base = {
    id: 'viewer1',
    version: 0,
    role: 'delegate',
    sites: ['site-b'],
    devices: [],
    until: now + 1000,
    grants: ['reports', 'support'],
  }

  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...base, grants: ['admin'] }, now),
    isError(400, 'invalid-access-scope'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...base, until: null }, now),
    isError(400, 'invalid-access-until'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...base, devices: [{ id: 'dev-a1', generation: 1 }] }, now),
    isError(400, 'invalid-access-scope'))

  const listed = ledger.execute(ADMIN, 'access.set', base, now)
  assert.deepEqual(memberEntry(listed, 'viewer1'), {
    id: 'viewer1',
    label: 'Viewer One',
    email: 'viewer@example.com',
    team: 'Ops',
    role: 'delegate',
    sites: ['site-b'],
    devices: [],
    until: now + 1000,
    version: 1,
    grants: ['reports', 'support'],
    pendingRevocation: true,
    configuredSites: ['site-a', 'site-b'],
    revocationEvents: [{
      at: now,
      version: 1,
      cause: 'assignment-change',
      siteCount: 1,
      deviceCount: 0,
      grantCount: 0,
    }],
  })

  const active = ledger.resolve(VIEWER, now + 999)
  assert.equal(active.role, 'delegate')
  assert.deepEqual(active.sites, ['site-b'])
  assert.deepEqual(active.grants, ['reports', 'support'])
  assert.equal(active.until, now + 1000)
  assert.equal(ledger.execute(VIEWER, 'access.self', {}, now + 999).role, 'delegate')
  assert.throws(() => ledger.execute(VIEWER, 'access.list', {}, now + 999), isError(403, 'access-denied'))

  const expired = ledger.resolve(VIEWER, now + 1000)
  assert.deepEqual(expired, {
    role: 'disabled',
    sites: [],
    devices: [],
    grants: [],
    version: 1,
    until: now + 1000,
    pendingRevocation: true,
  })
  assert.equal(ledger.execute(VIEWER, 'access.self', {}, now + 1000).role, 'disabled')
})

test('employee assignments pin active identity and exclude retired, moved, or replaced devices', () => {
  const fixture = setup()
  const { ledger, devices } = fixture
  const now = 5000
  const valid = {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }

  assert.throws(() => ledger.execute(ADMIN, 'access.set', {
    ...valid,
    devices: [{ id: 'dev-a1', generation: 2 }],
  }, now), isError(409, 'access-device-conflict'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', {
    ...valid,
    sites: ['site-a'],
  }, now), isError(400, 'invalid-access-scope'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', {
    ...valid,
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-a1', generation: 1 }],
  }, now), isError(400, 'invalid-access-payload'))

  const listed = ledger.execute(ADMIN, 'access.set', valid, now)
  assert.equal(memberEntry(listed, 'emp1').role, 'employee')
  assert.deepEqual(memberEntry(listed, 'emp1').sites, ['site-a', 'site-b'])
  assert.deepEqual(memberEntry(listed, 'emp1').devices, ['dev-a1', 'dev-b1'])
  assert.equal(memberEntry(listed, 'emp1').version, 1)
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, ['dev-a1', 'dev-b1'])
  assert.equal(ledger.execute(EMPLOYEE, 'access.self', {}, now).version, 1)

  // Re-tagging a device id with a new generation and fingerprint drops the old pin.
  const configA = devices.get('dev-a1')
  configA.generation = 2
  configA.fingerprint = 'fp-a2'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, ['dev-b1'])

  // Moving a device to another site excludes it, even if its id and generation survive.
  const configB = devices.get('dev-b1')
  configB.site = 'site-c'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
    { id: 'dev-b1', site: 'site-c', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, [])

  // A replacement fingerprint or binding cannot reuse the pinned assignment.
  configB.site = 'site-b'
  configB.fingerprint = 'fp-b2'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b2' },
  ])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, [])
  configB.fingerprint = 'fp-b1'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b2', fingerprint: 'fp-b1' },
  ])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, [])

  // Retiring all active rows leaves no assigned devices.
  fixture.setActive([])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, [])

  // Explicit reauthorization pins the new enrollment identity.
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  const reauthorized = ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 1,
    role: 'employee',
    sites: ['site-a'],
    devices: [{ id: 'dev-a1', generation: 2 }],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(reauthorized, 'emp1').version, 2)
  assert.deepEqual(memberEntry(reauthorized, 'emp1').devices, ['dev-a1'])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, ['dev-a1'])
  assert.equal(reauthorized.devices.find(device => device.id === 'dev-a1').generation, 2)
})

test('changed or removed identity never inherits the old assignment', () => {
  const fixture = setup()
  const { ledger } = fixture

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  })

  const replacedMembers = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, subject: 'viewer-sub-new' } : member
  ))
  const newViewer = { id: 'viewer1', issuer: 'idp', subject: 'viewer-sub-new' }
  const changed = fixture.makeLedger({ members: replacedMembers })

  const replaced = changed.resolve(newViewer)
  assert.equal(replaced.role, 'disabled')
  assert.deepEqual(replaced.sites, [])
  assert.deepEqual(replaced.devices, [])
  assert.deepEqual(replaced.grants, [])
  assert.equal(replaced.version, 1)
  assert.equal(changed.resolve(VIEWER).role, 'disabled')

  const listed = changed.execute(ADMIN, 'access.list', {})
  assert.equal(memberEntry(listed, 'viewer1').role, 'disabled')
  assert.deepEqual(memberEntry(listed, 'viewer1').sites, [])
  assert.equal(memberEntry(listed, 'admin1').role, 'admin')

  changed.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'viewer',
    sites: ['site-b'],
    devices: [],
    until: null,
    grants: [],
  })
  const rebound = changed.resolve(newViewer)
  assert.equal(rebound.role, 'viewer')
  assert.deepEqual(rebound.sites, ['site-b'])
  assert.equal(rebound.version, 2)
  assert.equal(changed.resolve(VIEWER).role, 'disabled')

  const removed = fixture.makeLedger({
    members: replacedMembers.filter(member => member.id !== 'viewer1'),
  })
  const removedState = removed.resolve(newViewer)
  assert.equal(removedState.role, 'disabled')
  assert.deepEqual(removedState.sites, [])
  assert.equal(removedState.version, 2)

  fixture.db.prepare(`
    UPDATE access_ledger_assignments SET sites_json = ?
    WHERE organization_id = ? AND member_id = ?
  `).run('{', 'org-1', 'viewer1')
  const malformed = changed.resolve(newViewer)
  assert.equal(malformed.role, 'disabled')
  assert.deepEqual(malformed.sites, [])
  assert.equal(malformed.version, 2)
})

test('resolve intersects stored scope with current sites and configured sites', () => {
  const fixture = setup()
  fixture.ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    grants: [],
  })

  const smaller = fixture.makeLedger({ sites: [{ id: 'site-a', label: 'Site A' }] })
  assert.deepEqual(smaller.resolve(VIEWER).sites, ['site-a'])
  assert.deepEqual(smaller.execute(ADMIN, 'access.list', {}).sites, [{ id: 'site-a', label: 'Site A' }])
  assert.deepEqual(memberEntry(smaller.execute(ADMIN, 'access.list', {}), 'viewer1').configuredSites, ['site-a'])

  // Shrinking via current sites durably quarantines site-b, so later config changes cannot restore it.
  const configured = fixture.makeLedger({
    members: baseMembers().map(member => (
      member.id === 'viewer1' ? { ...member, sites: ['site-b'] } : member
    )),
  })
  assert.deepEqual(configured.resolve(VIEWER).sites, [])

  const restored = fixture.makeLedger()
  assert.deepEqual(restored.resolve(VIEWER).sites, [])
  const reopened = fixture.makeLedger()
  assert.deepEqual(reopened.resolve(VIEWER).sites, [])
})

test('first configured site change directly to site-b preserves the direct intersection', () => {
  const fixture = setup()
  fixture.ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    grants: [],
  })

  const configured = fixture.makeLedger({
    members: baseMembers().map(member => (
      member.id === 'viewer1' ? { ...member, sites: ['site-b'] } : member
    )),
  })
  assert.deepEqual(configured.resolve(VIEWER).sites, ['site-b'])
})

test('first compatible assignment with no prior access does not spuriously set pending', () => {
  const members = [
    ...baseMembers(),
    { id: 'fresh1', label: 'Fresh', role: 'viewer', sites: [], issuer: 'idp', subject: 'fresh-sub' },
  ]
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = 2000
  const FRESH = { id: 'fresh1', issuer: 'idp', subject: 'fresh-sub' }

  assert.equal(ledger.resolve(FRESH, now).pendingRevocation, false)
  const first = ledger.execute(ADMIN, 'access.set', {
    id: 'fresh1',
    version: 0,
    role: 'delegate',
    sites: [],
    devices: [],
    until: now + 5000,
    grants: ['reports'],
  }, now)
  assert.equal(memberEntry(first, 'fresh1').role, 'delegate')
  assert.equal(memberEntry(first, 'fresh1').pendingRevocation, false)
  assert.deepEqual(ledger.authorityLossHistory('fresh1'), [])

  const roleOnly = ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 5000,
    grants: ['audit'],
  }, now)
  assert.equal(memberEntry(roleOnly, 'viewer1').role, 'delegate')
  assert.equal(memberEntry(roleOnly, 'viewer1').pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('viewer1'), [{
    memberId: 'viewer1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  }])

  const lostGrant = ledger.execute(ADMIN, 'access.set', {
    id: 'fresh1',
    version: 1,
    role: 'viewer',
    sites: [],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(lostGrant, 'fresh1').pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('fresh1'), [{
    memberId: 'fresh1',
    version: 2,
    cause: 'assignment-change',
    lostRights: { sites: [], grants: ['reports'], devices: [] },
    at: now,
  }])
})

test('expired grants are refused while previously persisted expiry fails closed', () => {
  const fixture = setup()
  const { ledger } = fixture
  const now = 100_000
  const base = {
    id: 'viewer1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 60_000,
    grants: ['reports'],
  }

  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...base, until: now }, now),
    isError(400, 'invalid-access-until'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', { ...base, until: now - 1 }, now),
    isError(400, 'invalid-access-until'))
  assert.throws(() => ledger.execute(ADMIN, 'access.set', {
    ...base, role: 'viewer', grants: [], until: now,
  }, now), isError(400, 'invalid-access-until'))
  assert.equal(ledger.resolve(VIEWER, now).version, 0)

  const granted = ledger.execute(ADMIN, 'access.set', base, now)
  assert.equal(memberEntry(granted, 'viewer1').pendingRevocation, false)
  const active = ledger.resolve(VIEWER, now + 59_999)
  assert.equal(active.role, 'delegate')
  assert.equal(active.pendingRevocation, false)
  assert.deepEqual(ledger.authorityLossHistory('viewer1'), [])
  assert.deepEqual(ledger.resolve(VIEWER, now + 60_000), {
    role: 'disabled',
    sites: [],
    devices: [],
    grants: [],
    version: 1,
    until: now + 60_000,
    pendingRevocation: true,
  })
  assert.equal(ledger.resolve(VIEWER, now + 120_000).role, 'disabled')

  const history = ledger.authorityLossHistory('viewer1')
  assert.deepEqual(history, [{
    memberId: 'viewer1',
    version: 1,
    cause: 'expiry',
    lostRights: { sites: ['site-a', 'site-b'], grants: ['reports'], devices: [] },
    at: now + 60_000,
  }])
  const exposed = JSON.stringify(history)
  for (const secret of ['idp', 'viewer-sub', 'fp-a1', 'bind-a1', 'issuer', 'subject', 'fingerprint', 'binding']) {
    assert.equal(exposed.includes(secret), false)
  }
})

test('pending revocation clears only with current host receipt evidence and stale receipts never revive scope', () => {
  const fixture = setup()
  const { ledger, db } = fixture
  const now = 50_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, true)

  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 0, receiptId: 'r0', at: now }),
    isError(400, 'invalid-revocation-receipt'))
  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: -1, receiptId: 'r-neg', at: now }),
    isError(400, 'invalid-revocation-receipt'))
  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 2, receiptId: 'r-future', at: now }),
    isError(409, 'access-version-conflict'))
  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 1, at: now }),
    isError(400, 'invalid-revocation-receipt'))
  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 1, receiptId: ' ', at: now }),
    isError(400, 'invalid-revocation-receipt'))
  assert.throws(() => ledger.execute(ADMIN, 'access.confirm', {
    id: 'viewer1', version: 1, receiptId: 'browser', at: now,
  }, now), isError(400, 'invalid-access-action'))
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, true)

  const confirmed = ledger.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r1', at: now })
  assert.equal(confirmed.pendingRevocation, false)
  assert.deepEqual(ledger.resolve(VIEWER, now).sites, ['site-a'])
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 1)

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'viewer',
    sites: ['site-b'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, true)
  assert.deepEqual(ledger.resolve(VIEWER, now).sites, ['site-b'])

  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 2, receiptId: 'r1', at: now }),
    isError(409, 'access-receipt-stale'))
  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r2', at: now }),
    isError(409, 'access-version-conflict'))
  assert.deepEqual(ledger.resolve(VIEWER, now), {
    role: 'viewer',
    sites: ['site-b'],
    devices: [],
    grants: [],
    version: 2,
    until: null,
    pendingRevocation: true,
  })

  ledger.confirmRevocation({ id: 'viewer1', version: 2, receiptId: 'r2', at: now + 1 })
  assert.equal(ledger.resolve(VIEWER, now + 1).pendingRevocation, false)
  assert.deepEqual(ledger.resolve(VIEWER, now + 1).sites, ['site-b'])
  assert.throws(() => ledger.confirmRevocation({ id: 'viewer1', version: 2, receiptId: 'r3', at: now + 2 }),
    isError(409, 'access-revocation-not-pending'))
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 2)
})

test('prior persisted profile identities are differentiated and stale saved pins do not set pending', () => {
  const fixture = setup()
  const { ledger } = fixture
  const now = 70_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, false)

  const replaced = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, subject: 'viewer-sub-new' } : member
  ))
  const sweepStart = Date.now()
  const changed = fixture.makeLedger({ members: replaced })
  const sweepEnd = Date.now()
  const NEW_VIEWER = { id: 'viewer1', issuer: 'idp', subject: 'viewer-sub-new' }
  assert.equal(changed.resolve(NEW_VIEWER, now).role, 'disabled')
  assert.equal(changed.resolve(NEW_VIEWER, now).version, 1)
  assert.equal(changed.resolve(VIEWER, now).role, 'disabled')

  const listed = changed.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(listed, 'viewer1').version, 2)
  assert.equal(memberEntry(listed, 'viewer1').pendingRevocation, true)
  assert.deepEqual(changed.resolve(NEW_VIEWER, now).sites, ['site-a'])
  assert.equal(changed.resolve(VIEWER, now).role, 'disabled')
  const identityLoss = changed.authorityLossHistory('viewer1')
  assert.equal(identityLoss.length, 1)
  assert.deepEqual({
    memberId: identityLoss[0].memberId,
    version: identityLoss[0].version,
    cause: identityLoss[0].cause,
    lostRights: identityLoss[0].lostRights,
  }, {
    memberId: 'viewer1',
    version: 1,
    cause: 'identity-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
  })
  assert.ok(identityLoss[0].at >= sweepStart && identityLoss[0].at <= sweepEnd)
  const exposedIdentity = JSON.stringify(identityLoss)
  for (const secret of ['idp', 'viewer-sub', 'viewer-sub-new', 'fingerprint', 'binding']) {
    assert.equal(exposedIdentity.includes(secret), false)
  }
})

test('binding changes are recorded without raw fingerprints and stale saved pins do not set pending', () => {
  const fixture = setup()
  const { ledger } = fixture
  const now = 80_000

  const first = ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(first, 'emp1').pendingRevocation, true)
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, ['dev-a1', 'dev-b1'])

  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1-new', fingerprint: 'fp-a1' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  assert.deepEqual(ledger.resolve(EMPLOYEE, now).devices, ['dev-b1'])
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, true)
  const bindingHistory = ledger.authorityLossHistory('emp1')
    .filter(entry => entry.cause === 'binding-change')
  assert.deepEqual(bindingHistory, [{
    memberId: 'emp1',
    version: 1,
    cause: 'binding-change',
    lostRights: { sites: [], grants: [], devices: ['dev-a1'] },
    at: now,
  }])
  const exposed = JSON.stringify(bindingHistory)
  for (const secret of ['idp', 'emp-sub', 'fp-a1', 'fp-b1', 'bind-a1-new', 'bind-b1', 'fingerprint']) {
    assert.equal(exposed.includes(secret), false)
  }

  const next = ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 1,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(next, 'emp1').pendingRevocation, true)
  assert.deepEqual(memberEntry(next, 'emp1').devices, ['dev-b1'])
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'assignment-change').length, 1)
})

test('same-site site-wide viewer narrowing to delegate or employee records loss and pending once', () => {
  const members = [
    ...baseMembers().map(member => (
      member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
    )),
    { id: 'viewerFull', label: 'Viewer Full', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'vf-sub' },
    { id: 'viewerRep', label: 'Viewer Reports', role: 'viewer', sites: ['site-a'], issuer: 'idp', subject: 'vr-sub' },
    { id: 'viewerAudit', label: 'Viewer Audit', role: 'viewer', sites: ['site-a'], issuer: 'idp', subject: 'va-sub' },
  ]
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = 10_000
  const FULL = { id: 'viewerFull', issuer: 'idp', subject: 'vf-sub' }
  const REP = { id: 'viewerRep', issuer: 'idp', subject: 'vr-sub' }
  const AUDIT = { id: 'viewerAudit', issuer: 'idp', subject: 'va-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewerFull',
    version: 0,
    role: 'employee',
    sites: ['site-a'],
    devices: [{ id: 'dev-a1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(FULL, now).pendingRevocation, true)
  assert.deepEqual(ledger.resolve(FULL, now).devices, ['dev-a1'])
  assert.deepEqual(ledger.authorityLossHistory('viewerFull'), [{
    memberId: 'viewerFull',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  }])
  assert.equal(ledger.resolve(FULL, now + 1).pendingRevocation, true)
  assert.equal(ledger.authorityLossHistory('viewerFull').length, 1)

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewerRep',
    version: 0,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 5000,
    grants: ['reports'],
  }, now)
  assert.equal(ledger.resolve(REP, now).pendingRevocation, false)
  assert.deepEqual(ledger.authorityLossHistory('viewerRep'), [])
  assert.equal(ledger.resolve(REP, now + 1).pendingRevocation, false)

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewerAudit',
    version: 0,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 5000,
    grants: ['audit'],
  }, now)
  assert.equal(ledger.resolve(AUDIT, now).pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('viewerAudit'), [{
    memberId: 'viewerAudit',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a'], grants: [], devices: [] },
    at: now,
  }])
})

test('configured site reduction and pin re-enrollment persist canonical losses and confirmation is idempotent', () => {
  const fixture = setup()
  const { ledger } = fixture
  const now = Date.now() + 100_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-initial', at: now }, now)
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, false)

  const sweepStart = Date.now()
  const reduced = fixture.makeLedger({
    members: baseMembers().map(member => (
      member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
    )),
  })
  const sweepEnd = Date.now()
  const narrowed = reduced.resolve(EMPLOYEE, now + 1)
  assert.deepEqual(narrowed.sites, ['site-a'])
  assert.deepEqual(narrowed.devices, ['dev-a1'])
  assert.equal(narrowed.pendingRevocation, true)
  const reducedLosses = reduced.authorityLossHistory('emp1').slice(1)
  assert.equal(reducedLosses.length, 1)
  assert.deepEqual({
    memberId: reducedLosses[0].memberId,
    version: reducedLosses[0].version,
    cause: reducedLosses[0].cause,
    lostRights: reducedLosses[0].lostRights,
  }, {
    memberId: 'emp1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: ['dev-b1'] },
  })
  assert.ok(reducedLosses[0].at >= sweepStart && reducedLosses[0].at <= sweepEnd)
  assert.equal(reduced.resolve(EMPLOYEE, now + 2).pendingRevocation, true)
  assert.equal(reduced.authorityLossHistory('emp1').length, 2)
  reduced.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-site', at: now + 1 }, now + 2)
  assert.equal(reduced.resolve(EMPLOYEE, now + 3).pendingRevocation, false)
  assert.equal(reduced.authorityLossHistory('emp1').length, 2)

  const configA = fixture.devices.get('dev-a1')
  configA.generation = 2
  configA.fingerprint = 'fp-a2'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  const changedPin = ledger.resolve(EMPLOYEE, now + 4)
  assert.deepEqual(changedPin.devices, [])
  assert.equal(changedPin.pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change'), [{
    memberId: 'emp1',
    version: 1,
    cause: 'binding-change',
    lostRights: { sites: [], grants: [], devices: ['dev-a1'] },
    at: now + 4,
  }])
  assert.equal(ledger.resolve(EMPLOYEE, now + 5).pendingRevocation, true)
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change').length, 1)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-pin', at: now + 4 }, now + 5)
  assert.equal(ledger.resolve(EMPLOYEE, now + 6).pendingRevocation, false)
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change').length, 1)
})

test('expiry and identity replacement persist pending, reject stale or future receipts, and never reactivate implicitly', () => {
  const members = [
    ...baseMembers(),
    { id: 'temp1', label: 'Temp One', role: 'viewer', sites: [], issuer: 'idp', subject: 'temp-sub' },
    { id: 'id1', label: 'Identity One', role: 'viewer', sites: ['site-a'], issuer: 'idp', subject: 'id1-sub' },
  ]
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = 30_000
  const TEMP = { id: 'temp1', issuer: 'idp', subject: 'temp-sub' }
  const ID1 = { id: 'id1', issuer: 'idp', subject: 'id1-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'temp1',
    version: 0,
    role: 'delegate',
    sites: [],
    devices: [],
    until: now + 1000,
    grants: ['reports'],
  }, now)
  assert.equal(ledger.resolve(TEMP, now).pendingRevocation, false)
  const expired = ledger.resolve(TEMP, now + 1000)
  assert.equal(expired.role, 'disabled')
  assert.equal(expired.until, now + 1000)
  assert.equal(expired.version, 1)
  assert.equal(expired.pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('temp1'), [{
    memberId: 'temp1',
    version: 1,
    cause: 'expiry',
    lostRights: { sites: [], grants: ['reports'], devices: [] },
    at: now + 1000,
  }])
  assert.throws(() => ledger.confirmRevocation({ id: 'temp1', version: 1, receiptId: 'r-stale', at: now + 999 }, now + 1500),
    isError(409, 'access-receipt-stale'))
  assert.throws(() => ledger.confirmRevocation({ id: 'temp1', version: 1, receiptId: 'r-future', at: now + 2000 }, now + 1500),
    isError(400, 'invalid-revocation-receipt'))
  const confirmedExpiry = ledger.confirmRevocation({ id: 'temp1', version: 1, receiptId: 'r-exp', at: now + 1000 }, now + 1500)
  assert.equal(confirmedExpiry.role, 'disabled')
  assert.equal(confirmedExpiry.pendingRevocation, false)
  assert.equal(ledger.resolve(TEMP, now + 1600).pendingRevocation, false)
  assert.equal(ledger.resolve(TEMP, now + 1600).role, 'disabled')
  const replay = ledger.confirmRevocation({ id: 'temp1', version: 1, receiptId: 'r-exp', at: now + 1000 }, now + 2000)
  assert.equal(replay.role, 'disabled')
  assert.equal(replay.until, now + 1000)

  ledger.execute(ADMIN, 'access.set', {
    id: 'id1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(ID1, now).pendingRevocation, false)

  assert.equal(ledger.resolve({ id: 'id1', issuer: 'idp', subject: '' }, now).role, 'disabled')
  assert.equal(ledger.resolve({ id: 'id1', issuer: 'idp', subject: 'wrong-sub' }, now).role, 'disabled')
  assert.equal(ledger.resolve(ID1, now).role, 'viewer')
  assert.equal(ledger.resolve(ID1, now).pendingRevocation, false)
  assert.deepEqual(ledger.authorityLossHistory('id1'), [])

  const replacedMembers = members.map(member => (
    member.id === 'id1' ? { ...member, subject: 'id1-sub-new' } : member
  ))
  const sweepStart = Date.now()
  const replaced = fixture.makeLedger({ members: replacedMembers })
  const sweepEnd = Date.now()
  const NEW_ID1 = { id: 'id1', issuer: 'idp', subject: 'id1-sub-new' }
  const atReplacement = Date.now()
  const invalidated = replaced.resolve(NEW_ID1, atReplacement)
  assert.equal(invalidated.role, 'disabled')
  assert.equal(invalidated.version, 1)
  assert.equal(invalidated.pendingRevocation, true)
  const identityHistory = replaced.authorityLossHistory('id1')
  assert.equal(identityHistory.length, 1)
  assert.deepEqual({
    memberId: identityHistory[0].memberId,
    version: identityHistory[0].version,
    cause: identityHistory[0].cause,
    lostRights: identityHistory[0].lostRights,
  }, {
    memberId: 'id1',
    version: 1,
    cause: 'identity-change',
    lostRights: { sites: ['site-a'], grants: [], devices: [] },
  })
  assert.ok(identityHistory[0].at >= sweepStart && identityHistory[0].at <= sweepEnd)
  const reopened = fixture.makeLedger({ members: replacedMembers })
  assert.equal(reopened.resolve(NEW_ID1, atReplacement + 1).pendingRevocation, true)
  assert.equal(reopened.authorityLossHistory('id1').length, 1)
  replaced.confirmRevocation({ id: 'id1', version: 1, receiptId: 'r-id', at: atReplacement }, atReplacement + 2)
  assert.equal(replaced.resolve(NEW_ID1, atReplacement + 3).pendingRevocation, false)
  assert.equal(replaced.resolve(NEW_ID1, atReplacement + 3).role, 'disabled')
  assert.equal(replaced.authorityLossHistory('id1').length, 1)

  const reverted = fixture.makeLedger({ members })
  const stillDisabled = reverted.resolve(ID1, atReplacement + 4)
  assert.equal(stillDisabled.role, 'disabled')
  assert.equal(stillDisabled.version, 1)
  assert.equal(stillDisabled.pendingRevocation, false)
  assert.equal(reverted.authorityLossHistory('id1').length, 1)

  reverted.execute(ADMIN, 'access.set', {
    id: 'id1',
    version: 1,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, atReplacement + 5)
  const rebound = reverted.resolve(ID1, atReplacement + 6)
  assert.equal(rebound.role, 'viewer')
  assert.deepEqual(rebound.sites, ['site-a'])
  assert.equal(rebound.version, 2)
  assert.equal(rebound.pendingRevocation, false)
})

test('stale receipt replay cannot clear a later loss in the same version', () => {
  const members = baseMembers().map(member => (
    member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
  ))
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = 60_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a'],
    devices: [{ id: 'dev-a1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r0', at: now }, now)
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, false)

  const configA = fixture.devices.get('dev-a1')
  configA.generation = 2
  configA.fingerprint = 'fp-a2'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
  ])
  assert.equal(ledger.resolve(EMPLOYEE, now + 1000).pendingRevocation, true)
  assert.throws(
    () => ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r0', at: now }, now + 2000),
    isError(409, 'access-receipt-stale'),
  )
  assert.equal(ledger.resolve(EMPLOYEE, now + 2000).pendingRevocation, true)
  const fresh = ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r1', at: now + 1000 }, now + 2000)
  assert.equal(fresh.pendingRevocation, false)
  assert.equal(ledger.resolve(EMPLOYEE, now + 3000).pendingRevocation, false)
})

test('legacy unconfirmed losses are reconciled on reopen without recreating confirmed pending', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 70_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'expiry', JSON.stringify({ sites: ['site-b'], grants: [], devices: [] }), now + 10)

  const reopened = fixture.makeLedger()
  const state = reopened.resolve(VIEWER, now + 20)
  assert.equal(state.role, 'viewer')
  assert.equal(state.pendingRevocation, true)
  reopened.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r-legacy', at: now + 10 }, now + 30)
  assert.equal(reopened.resolve(VIEWER, now + 40).pendingRevocation, false)
})

test('nested transaction rollback restores receipt, pending flag, pin quarantine, and losses', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 40_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1-new', fingerprint: 'fp-a1' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  const before = {
    losses: db.prepare('SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count,
    receipts: db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count,
    devices: db.prepare('SELECT devices_json FROM access_ledger_assignments WHERE organization_id = ? AND member_id = ?').get('org-1', 'emp1').devices_json,
  }
  db.exec(`
    CREATE TRIGGER fail_pin_quarantine
    BEFORE UPDATE ON access_ledger_assignments
    WHEN NEW.devices_json <> OLD.devices_json
    BEGIN
      SELECT RAISE(ABORT, 'quarantine-fail');
    END
  `)
  assert.throws(() => ledger.confirmRevocation({
    id: 'emp1', version: 1, receiptId: 'r-nested', at: now,
  }, now + 1), /quarantine-fail/)

  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, before.receipts)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, before.losses)
  const pendingRow = db.prepare('SELECT pending_revocation, devices_json FROM access_ledger_assignments WHERE organization_id = ? AND member_id = ?').get('org-1', 'emp1')
  assert.equal(pendingRow.pending_revocation, 1)
  assert.equal(pendingRow.devices_json, before.devices)

  db.exec('DROP TRIGGER fail_pin_quarantine')
  assert.equal(ledger.resolve(EMPLOYEE, now + 2).pendingRevocation, true)
  const confirmed = ledger.confirmRevocation({
    id: 'emp1', version: 1, receiptId: 'r-nested', at: now + 2,
  }, now + 3)
  assert.equal(confirmed.pendingRevocation, false)
  assert.deepEqual(confirmed.devices, ['dev-b1'])
})

test('delegate reports grant participates in effective site-wide read losses', () => {
  const members = baseMembers().map(member => (
    member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
  )).concat([
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a'], issuer: 'idp', subject: 'del-sub' },
  ])
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = 120_000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 5000,
    grants: ['reports'],
  }, now)
  assert.equal(ledger.resolve(DEL, now).pendingRevocation, false)
  assert.deepEqual(ledger.authorityLossHistory('del1'), [])

  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 1,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 5000,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(DEL, now).pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('del1'), [{
    memberId: 'del1',
    version: 2,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a'], grants: ['reports'], devices: [] },
    at: now,
  }])
  ledger.confirmRevocation({ id: 'del1', version: 2, receiptId: 'r-del', at: now }, now)

  const regranted = ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 2,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 5000,
    grants: ['reports'],
  }, now)
  assert.equal(memberEntry(regranted, 'del1').pendingRevocation, false)
  assert.equal(ledger.authorityLossHistory('del1').length, 1)
})

test('removing a configured member invalidates the saved profile before it can be restored', () => {
  const fixture = setup()
  const { ledger, db } = fixture
  const now = 130_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, false)

  const sweepStart = Date.now()
  fixture.makeLedger({ members: baseMembers().filter(member => member.id !== 'viewer1') })
  const sweepEnd = Date.now()
  const invalidationCount = db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_identity_invalidations
    WHERE organization_id = ? AND member_id = ? AND version = ?
  `).get('org-1', 'viewer1', 1).count
  assert.equal(invalidationCount, 1)
  const sweepPending = db.prepare(`
    SELECT pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1').pending_revocation
  assert.equal(sweepPending, 1)
  const sweepLosses = db.prepare(`
    SELECT cause, lost_json, at
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'identity-change'
  `).all('org-1', 'viewer1')
  assert.equal(sweepLosses.length, 1)
  assert.deepEqual(JSON.parse(sweepLosses[0].lost_json), {
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: [],
    readSites: ['site-a', 'site-b'],
    supportSites: [],
  })
  assert.ok(sweepLosses[0].at >= sweepStart && sweepLosses[0].at <= sweepEnd)

  const readded = fixture.makeLedger({ members: baseMembers() })
  const state = readded.resolve(VIEWER, now + 1)
  assert.equal(state.role, 'disabled')
  assert.deepEqual(state.sites, [])
  assert.equal(state.version, 1)
  assert.equal(state.pendingRevocation, true)
  const identityHistory = readded.authorityLossHistory('viewer1').filter(entry => entry.cause === 'identity-change')
  assert.equal(identityHistory.length, 1)
  assert.deepEqual(identityHistory[0], {
    memberId: 'viewer1',
    version: 1,
    cause: 'identity-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: sweepLosses[0].at,
  })
  assert.equal(readded.resolve(VIEWER, now + 2).pendingRevocation, true)
  assert.equal(readded.authorityLossHistory('viewer1').length, 1)
})

test('invalid saved pins remain quarantined until explicit reassignment', () => {
  const fixture = setup()
  const { ledger, db } = fixture
  const now = 140_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1-new', fingerprint: 'fp-a1' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  const first = ledger.resolve(EMPLOYEE, now + 1)
  assert.deepEqual(first.devices, ['dev-b1'])
  assert.equal(first.pendingRevocation, true)
  const stored = JSON.parse(db.prepare(`
    SELECT devices_json
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1').devices_json)
  assert.deepEqual(stored.map(pin => pin.id), ['dev-b1'])

  fixture.setActive(baseActive())
  const returned = ledger.resolve(EMPLOYEE, now + 2)
  assert.deepEqual(returned.devices, ['dev-b1'])
  assert.equal(returned.pendingRevocation, true)
  const bindingLosses = ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change')
  assert.equal(bindingLosses.length, 1)
  assert.deepEqual(bindingLosses[0].lostRights.devices, ['dev-a1'])

  assert.deepEqual(ledger.resolve(EMPLOYEE, now + 3).devices, ['dev-b1'])
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change').length, 1)

  const reassigned = ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 1,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now + 4)
  assert.deepEqual(memberEntry(reassigned, 'emp1').devices, ['dev-a1', 'dev-b1'])
})

test('receipt watermark uses loss rowids so same-millisecond losses are not ignored', () => {
  const fixture = setup()
  const { ledger } = fixture
  const t0 = 150_000
  const sameMs = 160_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, t0)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r0', at: t0 }, t0)

  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1-new', fingerprint: 'fp-a1' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  assert.deepEqual(ledger.resolve(EMPLOYEE, sameMs).devices, ['dev-b1'])
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r1', at: sameMs }, sameMs)

  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1-new', fingerprint: 'fp-a1' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1-new', fingerprint: 'fp-b1' },
  ])
  const second = ledger.resolve(EMPLOYEE, sameMs)
  assert.deepEqual(second.devices, [])
  assert.equal(second.pendingRevocation, true)
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change').length, 2)

  assert.throws(
    () => ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r1', at: sameMs }, sameMs),
    isError(409, 'access-receipt-stale'),
  )
  const confirmed = ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r2', at: sameMs }, sameMs + 1)
  assert.equal(confirmed.pendingRevocation, false)

  assert.equal(ledger.resolve(EMPLOYEE, sameMs + 2).pendingRevocation, false)
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change').length, 2)
  const replay = ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r2', at: sameMs }, sameMs + 3)
  assert.equal(replay.pendingRevocation, false)
  assert.equal(ledger.authorityLossHistory('emp1').filter(entry => entry.cause === 'binding-change').length, 2)
})

test('legacy receipt tables migrate to rowid loss cutoff watermarks', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE access_ledger_authority_loss (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      cause TEXT NOT NULL,
      lost_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      UNIQUE (organization_id, member_id, version, cause, lost_json)
    )
  `)
  db.exec(`
    CREATE TABLE access_ledger_revocation_receipts (
      organization_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, receipt_id)
    )
  `)
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'expiry', JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }), 99)
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'expiry', JSON.stringify({ sites: ['site-b'], grants: [], devices: [] }), 100)
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at)
    VALUES (?, ?, ?, ?, ?)
  `).run('org-1', 'r-old', 'viewer1', 1, 100)

  createAccessLedger({
    db,
    organizationId: 'org-1',
    members: baseMembers(),
    sites: baseSites(),
    devices: baseDevices(),
    readActive: () => baseActive(),
  })
  const columns = db.prepare('PRAGMA table_info(access_ledger_revocation_receipts)').all().map(column => column.name)
  assert.equal(columns.includes('loss_cutoff'), true)
  const row = db.prepare('SELECT loss_cutoff FROM access_ledger_revocation_receipts WHERE receipt_id = ?').get('r-old')
  assert.equal(row.loss_cutoff, 1)
})

test('configured site shrink persists narrowed sites for viewers and delegates and restoring config never resurrects them', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, false)
  assert.equal(ledger.resolve(DEL, now).pendingRevocation, false)

  const sweepStart = Date.now()
  const reduced = fixture.makeLedger({
    members: members.map(member => (
      member.id === 'viewer1' || member.id === 'del1' ? { ...member, sites: ['site-a'] } : member
    )),
  })
  const sweepEnd = Date.now()
  const viewerNarrowed = reduced.resolve(VIEWER, now + 1)
  assert.deepEqual(viewerNarrowed.sites, ['site-a'])
  assert.equal(viewerNarrowed.pendingRevocation, true)
  const delegateNarrowed = reduced.resolve(DEL, now + 1)
  assert.deepEqual(delegateNarrowed.sites, ['site-a'])
  assert.equal(delegateNarrowed.pendingRevocation, true)
  const viewerLosses = reduced.authorityLossHistory('viewer1')
  assert.equal(viewerLosses.length, 1)
  assert.deepEqual({
    memberId: viewerLosses[0].memberId,
    version: viewerLosses[0].version,
    cause: viewerLosses[0].cause,
    lostRights: viewerLosses[0].lostRights,
  }, {
    memberId: 'viewer1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: [] },
  })
  assert.ok(viewerLosses[0].at >= sweepStart && viewerLosses[0].at <= sweepEnd)
  const delegateLosses = reduced.authorityLossHistory('del1')
  assert.equal(delegateLosses.length, 1)
  assert.deepEqual({
    memberId: delegateLosses[0].memberId,
    version: delegateLosses[0].version,
    cause: delegateLosses[0].cause,
    lostRights: delegateLosses[0].lostRights,
  }, {
    memberId: 'del1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: [] },
  })
  assert.ok(delegateLosses[0].at >= sweepStart && delegateLosses[0].at <= sweepEnd)
  const storedSites = db.prepare(`
    SELECT member_id, sites_json
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id IN (?, ?)
    ORDER BY member_id
  `).all('org-1', 'viewer1', 'del1')
  assert.deepEqual(storedSites.map(row => [row.member_id, JSON.parse(row.sites_json)]), [
    ['del1', ['site-a']],
    ['viewer1', ['site-a']],
  ])
  reduced.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r-viewer', at: now + 1 }, now + 2)
  reduced.confirmRevocation({ id: 'del1', version: 1, receiptId: 'r-delegate', at: now + 1 }, now + 2)
  assert.equal(reduced.resolve(VIEWER, now + 3).pendingRevocation, false)
  assert.equal(reduced.resolve(DEL, now + 3).pendingRevocation, false)

  const restored = fixture.makeLedger({ members })
  const viewerRestored = restored.resolve(VIEWER, now + 4)
  assert.deepEqual(viewerRestored.sites, ['site-a'])
  assert.equal(viewerRestored.pendingRevocation, false)
  const delegateRestored = restored.resolve(DEL, now + 4)
  assert.deepEqual(delegateRestored.sites, ['site-a'])
  assert.equal(delegateRestored.pendingRevocation, false)
  assert.equal(restored.authorityLossHistory('viewer1').length, 1)
  assert.equal(restored.authorityLossHistory('del1').length, 1)
  assert.deepEqual(restored.resolve(VIEWER, now + 5).sites, ['site-a'])
  assert.equal(restored.authorityLossHistory('viewer1').length, 1)
})

test('startup identity mismatch records durable loss and pending before lookup so swapping config back cannot resurrect', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 210_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r-init', at: now }, now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, false)

  const rotatedMembers = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, subject: 'viewer-rotated' } : member
  ))
  fixture.makeLedger({ members: rotatedMembers })
  assert.equal(db.prepare(`
    SELECT pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1').pending_revocation, 1)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_identity_invalidations
    WHERE organization_id = ? AND member_id = ? AND version = ? AND issuer = ? AND subject = ?
  `).get('org-1', 'viewer1', 1, 'idp', 'viewer-sub').count, 1)
  const mismatchLosses = db.prepare(`
    SELECT version, lost_json
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'identity-change'
  `).all('org-1', 'viewer1')
  assert.equal(mismatchLosses.length, 1)
  assert.equal(mismatchLosses[0].version, 1)
  assert.deepEqual(JSON.parse(mismatchLosses[0].lost_json), {
    sites: ['site-a'],
    grants: [],
    devices: [],
    readSites: ['site-a'],
    supportSites: [],
  })

  // Restoring the original configuration before any lookup still invalidates it.
  fixture.makeLedger({ members: baseMembers() })
  const swapped = fixture.makeLedger({ members: baseMembers() })
  const state = swapped.resolve(VIEWER, now + 1)
  assert.equal(state.role, 'disabled')
  assert.deepEqual(state.sites, [])
  assert.equal(state.version, 1)
  assert.equal(state.pendingRevocation, true)
  assert.equal(swapped.authorityLossHistory('viewer1').filter(entry => entry.cause === 'identity-change').length, 1)
})

test('legacy receipt watermark migration is conservative and atomic', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE access_ledger_authority_loss (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      cause TEXT NOT NULL,
      lost_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      UNIQUE (organization_id, member_id, version, cause, lost_json)
    )
  `)
  db.exec(`
    CREATE TABLE access_ledger_revocation_receipts (
      organization_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, receipt_id)
    )
  `)
  const insertLoss = db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const lost = site => JSON.stringify({ sites: [site], grants: [], devices: [] })
  insertLoss.run('org-1', 'viewer1', 1, 'expiry', lost('site-a'), 99)
  insertLoss.run('org-1', 'viewer1', 1, 'expiry', lost('site-b'), 100)
  insertLoss.run('org-1', 'viewer1', 1, 'expiry', lost('site-c'), 101)
  insertLoss.run('org-1', 'viewer1', 2, 'expiry', lost('site-d'), 50)
  insertLoss.run('org-1', 'viewer1', 2, 'expiry', lost('site-e'), 100)
  insertLoss.run('org-1', 'viewer1', 3, 'expiry', lost('site-f'), 50)
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at)
    VALUES (?, ?, ?, ?, ?)
  `).run('org-1', 'r-old', 'viewer1', 2, 100)
  db.exec(`
    CREATE TRIGGER fail_receipt_migration
    BEFORE UPDATE ON access_ledger_revocation_receipts
    BEGIN
      SELECT RAISE(ABORT, 'migration-fail');
    END
  `)
  const options = {
    db,
    organizationId: 'org-1',
    members: baseMembers(),
    sites: baseSites(),
    devices: baseDevices(),
    readActive: () => baseActive(),
  }
  assert.throws(() => createAccessLedger(options), /migration-fail/)
  const columnsBefore = db.prepare('PRAGMA table_info(access_ledger_revocation_receipts)').all().map(column => column.name)
  assert.equal(columnsBefore.includes('loss_cutoff'), false)
  db.exec('DROP TRIGGER fail_receipt_migration')
  createAccessLedger(options)
  const columnsAfter = db.prepare('PRAGMA table_info(access_ledger_revocation_receipts)').all().map(column => column.name)
  assert.equal(columnsAfter.includes('loss_cutoff'), true)
  const row = db.prepare('SELECT loss_cutoff FROM access_ledger_revocation_receipts WHERE receipt_id = ?').get('r-old')
  assert.equal(row.loss_cutoff, 1)
})

test('old receipt replay evaluates fresh losses before cutoff and rejects every replay without losing events', () => {
  const members = baseMembers().map(member => (
    member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
  ))
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = 220_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a'],
    devices: [{ id: 'dev-a1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r0', at: now }, now)
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, false)

  const configA = fixture.devices.get('dev-a1')
  configA.generation = 2
  configA.fingerprint = 'fp-a2'
  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 2, binding: 'bind-a2', fingerprint: 'fp-a2' },
  ])
  assert.throws(
    () => ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r0', at: now }, now + 1000),
    isError(409, 'access-receipt-stale'),
  )
  const bindingLosses = db.prepare(`
    SELECT at, lost_json
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'binding-change'
  `).all('org-1', 'emp1')
  assert.equal(bindingLosses.length, 1)
  assert.equal(bindingLosses[0].at, now + 1000)
  assert.deepEqual(JSON.parse(bindingLosses[0].lost_json), {
    sites: [],
    grants: [],
    devices: ['dev-a1'],
    readSites: [],
    supportSites: [],
  })
  assert.equal(db.prepare(`
    SELECT pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1').pending_revocation, 1)

  assert.throws(
    () => ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r0', at: now }, now + 2000),
    isError(409, 'access-receipt-stale'),
  )
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'binding-change'
  `).get('org-1', 'emp1').count, 1)
  const state = ledger.resolve(EMPLOYEE, now + 2001)
  assert.equal(state.pendingRevocation, true)
  assert.deepEqual(state.devices, [])
  const fresh = ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r1', at: now + 1000 }, now + 3000)
  assert.equal(fresh.pendingRevocation, false)
})

test('startup sweep durably narrows configured sites and pins before any reads and restore cannot resurrect', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-init', at: now }, now)
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, false)

  const sweepStart = Date.now()
  fixture.makeLedger({
    members: baseMembers().map(member => (
      member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
    )),
  })
  const sweepEnd = Date.now()
  const narrowed = db.prepare(`
    SELECT sites_json, devices_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(narrowed.sites_json), ['site-a'])
  assert.deepEqual(JSON.parse(narrowed.devices_json).map(pin => pin.id), ['dev-a1'])
  assert.equal(narrowed.pending_revocation, 1)
  const shrinkLosses = db.prepare(`
    SELECT version, cause, lost_json, at
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'assignment-change'
    ORDER BY id
  `).all('org-1', 'emp1')
  assert.equal(shrinkLosses.length, 2)
  assert.equal(shrinkLosses[1].version, 1)
  assert.deepEqual(JSON.parse(shrinkLosses[1].lost_json), {
    sites: ['site-b'],
    grants: [],
    devices: ['dev-b1'],
    readSites: ['site-b'],
    supportSites: [],
  })
  assert.ok(shrinkLosses[1].at >= sweepStart && shrinkLosses[1].at <= sweepEnd)

  // Restoring the broader configuration without any lookup cannot restore the narrowed scope.
  fixture.makeLedger()
  const restoredRow = db.prepare(`
    SELECT sites_json, devices_json
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(restoredRow.sites_json), ['site-a'])
  assert.deepEqual(JSON.parse(restoredRow.devices_json).map(pin => pin.id), ['dev-a1'])
  const restored = fixture.makeLedger().resolve(EMPLOYEE, now + 10)
  assert.deepEqual(restored.sites, ['site-a'])
  assert.deepEqual(restored.devices, ['dev-a1'])
  assert.equal(restored.pendingRevocation, true)
})

test('upgrade migrates retained unknown pins at the same version and preserves legitimate grants', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a'],
    devices: [{ id: 'dev-a1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-emp', at: now }, now)
  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 50_000,
    grants: ['reports', 'support'],
  }, now)
  ledger.confirmRevocation({ id: 'del1', version: 1, receiptId: 'r-del', at: now }, now)

  // Simulate an older database whose non-persisting quarantine left an unknown pin behind,
  // plus a previous-version grant loss that must not strip newly authorized grants.
  const employee = db.prepare(`
    SELECT devices_json FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  const storedPins = JSON.parse(employee.devices_json)
  storedPins.push({
    id: 'ghost-device',
    site: 'site-a',
    generation: 1,
    binding: 'ghost-binding',
    fingerprint: 'ghost-fingerprint',
  })
  db.prepare(`
    UPDATE access_ledger_assignments SET devices_json = ?
    WHERE organization_id = ? AND member_id = ?
  `).run(JSON.stringify(storedPins), 'org-1', 'emp1')
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'del1', 0, 'assignment-change', JSON.stringify({
    sites: [],
    grants: ['reports'],
    devices: [],
  }), now)

  const upgraded = fixture.makeLedger()
  const migratedPins = db.prepare(`
    SELECT devices_json, pending_revocation FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(migratedPins.devices_json).map(pin => pin.id), ['dev-a1'])
  assert.equal(migratedPins.pending_revocation, 1)
  const bindingLosses = db.prepare(`
    SELECT version, lost_json FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'binding-change'
  `).all('org-1', 'emp1')
  assert.equal(bindingLosses.length, 1)
  assert.equal(bindingLosses[0].version, 1)
  assert.deepEqual(JSON.parse(bindingLosses[0].lost_json), {
    sites: [],
    grants: [],
    devices: ['ghost-device'],
    readSites: [],
    supportSites: [],
  })
  const delegate = upgraded.resolve({ id: 'del1', issuer: 'idp', subject: 'del-sub' }, now + 1)
  assert.equal(delegate.role, 'delegate')
  assert.deepEqual(delegate.grants, ['reports', 'support'])
  assert.deepEqual(delegate.sites, ['site-a'])
})

test('startup sweep reads active rows lazily once only for retained employee pins', () => {
  const db = new DatabaseSync(':memory:')
  const active = baseActive()
  let reads = 0
  const readActive = () => {
    reads += 1
    return active
  }
  const members = [
    ...baseMembers(),
    { id: 'emp2', label: 'Employee Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'emp2-sub' },
  ]
  const makeLedger = (memberList = members) => createAccessLedger({
    db,
    organizationId: 'org-1',
    members: memberList,
    sites: baseSites(),
    devices: baseDevices(),
    readActive,
  })
  const ledger = makeLedger()
  assert.equal(reads, 0)

  const now = Date.now() + 100_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  reads = 0
  makeLedger()
  assert.equal(reads, 0)

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now)
  reads = 0
  makeLedger()
  assert.equal(reads, 0)

  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a'],
    devices: [{ id: 'dev-a1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp2',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  reads = 0
  makeLedger()
  assert.equal(reads, 1)

  // Identity loss for an employee with retained pins reuses the same single read.
  reads = 0
  makeLedger(members.filter(member => member.id !== 'emp1'))
  assert.equal(reads, 1)
})

test('legacy viewer-to-delegate same-site site loss is cleared only by exact audit proof while real losses quarantine', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now)
  assert.deepEqual(ledger.authorityLossHistory('del1'), [])
  assert.deepEqual(ledger.resolve(DEL, now).sites, ['site-a', 'site-b'])

  // Simulate the old bug: same-site viewer -> reports delegate recorded lost sites.
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'del1', 1, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: [],
  }), now)

  const migrated = fixture.makeLedger()
  const surviving = migrated.resolve(DEL, now + 1)
  assert.equal(surviving.role, 'delegate')
  assert.deepEqual(surviving.sites, ['site-a', 'site-b'])
  assert.deepEqual(surviving.grants, ['reports'])
  assert.equal(surviving.pendingRevocation, true)
  const survivingEntry = memberEntry(migrated.execute(ADMIN, 'access.list', {}, now + 1), 'del1')
  assert.equal(survivingEntry.pendingRevocation, true)
  assert.equal(Object.hasOwn(survivingEntry, 'revocationEvents'), false)
  const stored = db.prepare(`
    SELECT sites_json FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'del1')
  assert.deepEqual(JSON.parse(stored.sites_json), ['site-a', 'site-b'])

  // A genuine real revocation at the same version with a different audit timestamp is not cleared.
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'del1', 1, 'assignment-change', JSON.stringify({
    sites: ['site-b'],
    grants: [],
    devices: [],
  }), now + 5)
  const recurred = fixture.makeLedger()
  assert.deepEqual(recurred.resolve(DEL, now + 6).sites, ['site-a'])

  // A genuine later configured-site shrink still quarantines the removed site.
  const shrinkFixture = setup({ members })
  shrinkFixture.ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now)
  shrinkFixture.db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'del1', 1, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: [],
  }), now)
  const shrunk = shrinkFixture.makeLedger({
    members: members.map(member => (
      member.id === 'del1' ? { ...member, sites: ['site-a'] } : member
    )),
  })
  assert.deepEqual(shrunk.resolve(DEL, now + 1).sites, ['site-a'])
})

test('receipt migration covers same member and org only and stops before non-monotonic ineligible losses', () => {
  const db = new DatabaseSync(':memory:')
  db.exec(`
    CREATE TABLE access_ledger_assignments (
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      role TEXT NOT NULL,
      sites_json TEXT NOT NULL,
      devices_json TEXT NOT NULL,
      grants_json TEXT NOT NULL,
      until INTEGER,
      version INTEGER NOT NULL,
      issuer TEXT NOT NULL,
      subject TEXT NOT NULL,
      pending_revocation INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (organization_id, member_id)
    )
  `)
  db.exec(`
    CREATE TABLE access_ledger_authority_loss (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      cause TEXT NOT NULL,
      lost_json TEXT NOT NULL,
      at INTEGER NOT NULL,
      UNIQUE (organization_id, member_id, version, cause, lost_json)
    )
  `)
  db.exec(`
    CREATE TABLE access_ledger_revocation_receipts (
      organization_id TEXT NOT NULL,
      receipt_id TEXT NOT NULL,
      member_id TEXT NOT NULL,
      version INTEGER NOT NULL,
      confirmed_at INTEGER NOT NULL,
      PRIMARY KEY (organization_id, receipt_id)
    )
  `)
  db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'viewer1', 'viewer', JSON.stringify(['site-a', 'site-b']),
    JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'viewer-sub', 0,
  )
  const insertLoss = db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `)
  const lost = site => JSON.stringify({ sites: [site], grants: [], devices: [] })
  insertLoss.run('org-1', 'other1', 1, 'expiry', lost('site-c'), 999)
  insertLoss.run('org-1', 'viewer1', 1, 'expiry', lost('site-a'), 50)
  insertLoss.run('org-1', 'viewer1', 1, 'expiry', lost('site-b'), 200)
  insertLoss.run('org-1', 'viewer1', 1, 'expiry', lost('site-c'), 60)
  insertLoss.run('org-1', 'viewer1', 2, 'expiry', lost('site-d'), 40)
  insertLoss.run('org-2', 'viewer1', 1, 'expiry', lost('site-e'), 999)
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at)
    VALUES (?, ?, ?, ?, ?)
  `).run('org-1', 'r-nonmonotonic', 'viewer1', 1, 100)

  const ledger = createAccessLedger({
    db,
    organizationId: 'org-1',
    members: baseMembers(),
    sites: baseSites(),
    devices: baseDevices(),
    readActive: () => baseActive(),
  })
  const receipt = db.prepare(
    'SELECT loss_cutoff FROM access_ledger_revocation_receipts WHERE receipt_id = ?',
  ).get('r-nonmonotonic')
  assert.equal(receipt.loss_cutoff, 2)
  const assignment = db.prepare(`
    SELECT pending_revocation FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.equal(assignment.pending_revocation, 1)
  assert.equal(ledger.resolve(VIEWER, 300).pendingRevocation, true)
  assert.throws(
    () => ledger.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r-nonmonotonic', at: 100 }, 300),
    isError(409, 'access-receipt-stale'),
  )
})

test('legacy viewer-to-delegate audit quarantines only actual site loss and requires valid proof', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
    { id: 'del2', label: 'Delegate Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del2-sub' },
  ]
  const fixture = setup({ members })
  const { db } = fixture
  const now = Date.now() + 100_000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }
  const DEL2 = { id: 'del2', issuer: 'idp', subject: 'del2-sub' }
  const insertAssignment = (id, subject) => db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', id, 'delegate', JSON.stringify(['site-a', 'site-b']), JSON.stringify([]),
    JSON.stringify(['reports']), now + 50_000, 2, 'idp', subject, 0,
  )
  const insertAudit = (id, actorId, subject, afterSites, at) => db.prepare(`
    INSERT INTO access_ledger_audit
      (organization_id, actor_id, actor_issuer, actor_subject, action,
       target_id, version, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', actorId, 'idp', subject, 'access.set', id, 2,
    JSON.stringify({
      before: {
        role: 'viewer', sites: ['site-a', 'site-b'], devices: [], grants: [],
        until: null, version: 1, pendingRevocation: false,
      },
      requested: {
        role: 'delegate', sites: afterSites, devices: [], grants: ['reports'], until: now + 50_000,
      },
      after: {
        role: 'delegate', sites: afterSites, devices: [], grants: ['reports'],
        until: now + 50_000, version: 2, pendingRevocation: false,
      },
    }),
    at,
  )
  const insertLoss = (id, at) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', id, 2, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'], grants: [], devices: [],
  }), at)

  insertAssignment('del1', 'del-sub')
  insertAudit('del1', 'admin1', 'admin-sub', ['site-a'], now)
  insertLoss('del1', now)
  insertAssignment('del2', 'del2-sub')
  insertAudit('del2', 'viewer1', 'viewer-sub', ['site-a'], now + 10)
  insertLoss('del2', now + 10)

  const migrated = fixture.makeLedger()
  const retained = migrated.resolve(DEL, now + 1)
  assert.equal(retained.role, 'delegate')
  assert.deepEqual(retained.sites, ['site-a'])
  assert.deepEqual(retained.grants, ['reports'])
  assert.equal(retained.pendingRevocation, true)
  assert.equal(migrated.authorityLossHistory('del1').length, 1)

  const unproven = migrated.resolve(DEL2, now + 2)
  assert.equal(unproven.role, 'delegate')
  assert.deepEqual(unproven.sites, [])
  assert.equal(migrated.authorityLossHistory('del2').length, 1)

  const eventList = migrated.execute(ADMIN, 'access.list', {}, now + 1)
  assert.deepEqual(memberEntry(eventList, 'del1').revocationEvents, [{
    at: now,
    version: 2,
    cause: 'assignment-change',
    siteCount: 1,
    deviceCount: 0,
    grantCount: 0,
  }])
  assert.deepEqual(memberEntry(eventList, 'del2').revocationEvents, [{
    at: now + 10,
    version: 2,
    cause: 'assignment-change',
    siteCount: 2,
    deviceCount: 0,
    grantCount: 0,
  }])

  const reopened = fixture.makeLedger()
  assert.deepEqual(reopened.resolve(DEL, now + 3).sites, ['site-a'])
  assert.deepEqual(reopened.resolve(DEL2, now + 3).sites, [])
  assert.equal(reopened.authorityLossHistory('del1').length, 1)
  assert.equal(reopened.authorityLossHistory('del2').length, 1)
})

test('later same-version removal records a distinct real loss after an audited legacy over-record', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now)
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'del1', 1, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'], grants: [], devices: [],
  }), now)

  const migrated = fixture.makeLedger()
  assert.deepEqual(migrated.resolve(DEL, now + 1).sites, ['site-a', 'site-b'])
  migrated.confirmRevocation({ id: 'del1', version: 1, receiptId: 'r-legacy', at: now }, now + 2)
  assert.equal(migrated.resolve(DEL, now + 3).pendingRevocation, false)

  const sweepStart = Date.now()
  const shrunkMembers = members.map(member => (
    member.id === 'del1' ? { ...member, sites: [] } : member
  ))
  const shrunk = fixture.makeLedger({ members: shrunkMembers })
  const sweepEnd = Date.now()
  const removed = shrunk.resolve(DEL, now + 4)
  assert.equal(removed.role, 'delegate')
  assert.deepEqual(removed.sites, [])
  assert.equal(removed.pendingRevocation, true)

  const losses = shrunk.authorityLossHistory('del1')
  assert.equal(losses.length, 2)
  assert.deepEqual(losses[0], {
    memberId: 'del1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  })
  assert.notEqual(losses[1].cause, losses[0].cause)
  assert.deepEqual(losses[1].lostRights, { sites: ['site-a', 'site-b'], grants: [], devices: [] })
  assert.ok(losses[1].at >= sweepStart && losses[1].at <= sweepEnd)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = ?
  `).get('org-1', 'del1', 'assignment-change').count, 1)

  const reopened = fixture.makeLedger({ members: shrunkMembers })
  assert.equal(reopened.authorityLossHistory('del1').length, 2)
  assert.equal(reopened.resolve(DEL, now + 5).pendingRevocation, true)
  assert.throws(
    () => reopened.confirmRevocation({ id: 'del1', version: 1, receiptId: 'r-legacy', at: now }, now + 6),
    isError(409, 'access-receipt-stale'),
  )
  const confirmed = reopened.confirmRevocation({
    id: 'del1', version: 1, receiptId: 'r-real', at: now + 4,
  }, now + 6)
  assert.equal(confirmed.pendingRevocation, false)
  assert.deepEqual(confirmed.sites, [])

  const restored = fixture.makeLedger()
  assert.deepEqual(restored.resolve(DEL, now + 7).sites, [])
  assert.equal(restored.authorityLossHistory('del1').length, 2)
})

test('support-only delegate site narrowing records the support delta without viewer rights', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
    { id: 'both1', label: 'Both One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'both-sub' },
  ]
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = Date.now() + 100_000
  const SUP = { id: 'sup1', issuer: 'idp', subject: 'sup-sub' }
  const BOTH = { id: 'both1', issuer: 'idp', subject: 'both-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'sup1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['support'],
  }, now)
  ledger.confirmRevocation({ id: 'sup1', version: 1, receiptId: 'r-sup-init', at: now }, now)
  assert.equal(ledger.resolve(SUP, now + 1).pendingRevocation, false)

  ledger.execute(ADMIN, 'access.set', {
    id: 'sup1',
    version: 1,
    role: 'delegate',
    sites: ['site-a'],
    devices: [],
    until: now + 50_000,
    grants: ['support'],
  }, now + 10)
  const narrowed = ledger.resolve(SUP, now + 11)
  assert.equal(narrowed.role, 'delegate')
  assert.deepEqual(narrowed.sites, ['site-a'])
  assert.deepEqual(narrowed.grants, ['support'])
  assert.equal(narrowed.pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('sup1').filter(entry => entry.version === 2), [{
    memberId: 'sup1',
    version: 2,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: [] },
    at: now + 10,
  }])
  ledger.confirmRevocation({ id: 'sup1', version: 2, receiptId: 'r-sup-narrow', at: now + 10 }, now + 12)

  ledger.execute(ADMIN, 'access.set', {
    id: 'both1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports', 'support'],
  }, now)
  assert.equal(ledger.resolve(BOTH, now).pendingRevocation, false)
  ledger.execute(ADMIN, 'access.set', {
    id: 'both1',
    version: 1,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now + 20)
  const dropped = ledger.resolve(BOTH, now + 21)
  assert.equal(dropped.role, 'delegate')
  assert.deepEqual(dropped.grants, ['reports'])
  assert.deepEqual(dropped.sites, ['site-a', 'site-b'])
  assert.equal(dropped.pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('both1'), [{
    memberId: 'both1',
    version: 2,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: ['support'], devices: [] },
    at: now + 20,
  }])
  ledger.confirmRevocation({ id: 'both1', version: 2, receiptId: 'r-both', at: now + 20 }, now + 22)

  const reopened = fixture.makeLedger()
  const supState = reopened.resolve(SUP, now + 23)
  assert.equal(supState.role, 'delegate')
  assert.deepEqual(supState.sites, ['site-a'])
  assert.deepEqual(supState.grants, ['support'])
  assert.equal(supState.pendingRevocation, false)
  assert.equal(reopened.authorityLossHistory('sup1').length, 2)

  const bothState = reopened.resolve(BOTH, now + 23)
  assert.equal(bothState.role, 'delegate')
  assert.deepEqual(bothState.sites, ['site-a', 'site-b'])
  assert.deepEqual(bothState.grants, ['reports'])
  assert.equal(bothState.pendingRevocation, false)
  assert.equal(reopened.authorityLossHistory('both1').length, 1)
})

test('same-version config support loss stays distinct from an acknowledged initial read loss', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const SUP = { id: 'sup1', issuer: 'idp', subject: 'sup-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'sup1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['support'],
  }, now)
  assert.equal(ledger.resolve(SUP, now + 1).pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('sup1'), [{
    memberId: 'sup1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  }])
  ledger.confirmRevocation({ id: 'sup1', version: 1, receiptId: 'r-init', at: now }, now + 1)
  assert.equal(ledger.resolve(SUP, now + 2).pendingRevocation, false)
  assert.equal(fixture.makeLedger().resolve(SUP, now + 3).pendingRevocation, false)
  assert.equal(fixture.makeLedger().authorityLossHistory('sup1').length, 1)

  const shrunkMembers = members.map(member => (
    member.id === 'sup1' ? { ...member, sites: [] } : member
  ))
  const sweepStart = Date.now()
  const shrunk = fixture.makeLedger({ members: shrunkMembers })
  const sweepEnd = Date.now()
  const narrowed = shrunk.resolve(SUP, now + 4)
  assert.equal(narrowed.role, 'delegate')
  assert.deepEqual(narrowed.sites, [])
  assert.deepEqual(narrowed.grants, ['support'])
  assert.equal(narrowed.pendingRevocation, true)
  const losses = shrunk.authorityLossHistory('sup1')
  assert.equal(losses.length, 2)
  assert.deepEqual(losses[0], {
    memberId: 'sup1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  })
  assert.deepEqual({
    memberId: losses[1].memberId,
    version: losses[1].version,
    cause: losses[1].cause,
    lostRights: losses[1].lostRights,
  }, {
    memberId: 'sup1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
  })
  assert.ok(losses[1].at >= sweepStart && losses[1].at <= sweepEnd)
  const rows = db.prepare(`
    SELECT lost_json
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND version = ?
    ORDER BY id
  `).all('org-1', 'sup1', 1)
  assert.equal(rows.length, 2)
  assert.deepEqual(JSON.parse(rows[0].lost_json), {
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: [],
    readSites: ['site-a', 'site-b'],
    supportSites: [],
  })
  assert.deepEqual(JSON.parse(rows[1].lost_json), {
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: [],
    readSites: [],
    supportSites: ['site-a', 'site-b'],
  })
  assert.throws(
    () => shrunk.confirmRevocation({ id: 'sup1', version: 1, receiptId: 'r-init', at: now }, now + 5),
    isError(409, 'access-receipt-stale'),
  )
  assert.equal(shrunk.resolve(SUP, now + 5).pendingRevocation, true)
  const confirmed = shrunk.confirmRevocation({
    id: 'sup1',
    version: 1,
    receiptId: 'r-support',
    at: now + 5,
  }, now + 6)
  assert.equal(confirmed.pendingRevocation, false)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 2)

  const reopened = fixture.makeLedger({ members: shrunkMembers })
  assert.equal(reopened.resolve(SUP, now + 7).pendingRevocation, false)
  assert.equal(reopened.authorityLossHistory('sup1').length, 2)
  const repeated = fixture.makeLedger({ members: shrunkMembers })
  assert.equal(repeated.resolve(SUP, now + 8).pendingRevocation, false)
  assert.equal(repeated.authorityLossHistory('sup1').length, 2)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 2)

  const restored = fixture.makeLedger({ members })
  const restoredState = restored.resolve(SUP, now + 9)
  assert.equal(restoredState.role, 'delegate')
  assert.deepEqual(restoredState.sites, [])
  assert.deepEqual(restoredState.grants, ['support'])
  assert.equal(restoredState.pendingRevocation, false)
  assert.equal(restored.authorityLossHistory('sup1').length, 2)
})

test('legacy support-only restart quarantines a removed site and retains active grants', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
    { id: 'sup2', label: 'Support Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup2-sub' },
  ]
  const fixture = setup({ members })
  const { db } = fixture
  const now = Date.now() + 100_000
  const SUP = { id: 'sup1', issuer: 'idp', subject: 'sup-sub' }
  const SUP2 = { id: 'sup2', issuer: 'idp', subject: 'sup2-sub' }
  const insertAssignment = (id, subject) => db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', id, 'delegate', JSON.stringify(['site-a', 'site-b']), JSON.stringify([]),
    JSON.stringify(['support']), now + 50_000, 1, 'idp', subject, 0,
  )
  const insertLoss = (id, lost, at) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', id, 1, 'assignment-change', JSON.stringify(lost), at)

  insertAssignment('sup1', 'sup-sub')
  insertLoss('sup1', { sites: ['site-b'], grants: [], devices: [], supportSites: ['site-b'] }, now)
  insertAssignment('sup2', 'sup2-sub')
  insertLoss('sup2', { sites: ['site-b'], grants: [], devices: [] }, now)

  const restarted = fixture.makeLedger()
  for (const [id, user] of [['sup1', SUP], ['sup2', SUP2]]) {
    const row = db.prepare(`
      SELECT sites_json, pending_revocation
      FROM access_ledger_assignments
      WHERE organization_id = ? AND member_id = ?
    `).get('org-1', id)
    assert.deepEqual(JSON.parse(row.sites_json), ['site-a'])
    assert.equal(row.pending_revocation, 1)
    const state = restarted.resolve(user, now + 1)
    assert.equal(state.role, 'delegate')
    assert.deepEqual(state.sites, ['site-a'])
    assert.deepEqual(state.grants, ['support'])
    assert.equal(state.pendingRevocation, true)
    assert.equal(restarted.authorityLossHistory(id).length, 1)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 0)

  const repeated = fixture.makeLedger()
  for (const [id, user] of [['sup1', SUP], ['sup2', SUP2]]) {
    assert.deepEqual(repeated.resolve(user, now + 2).sites, ['site-a'])
    assert.equal(repeated.resolve(user, now + 2).pendingRevocation, true)
    assert.equal(repeated.authorityLossHistory(id).length, 1)
  }
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 0)

  repeated.confirmRevocation({ id: 'sup1', version: 1, receiptId: 'r-sup1', at: now }, now + 3)
  repeated.confirmRevocation({ id: 'sup2', version: 1, receiptId: 'r-sup2', at: now }, now + 3)
  const acked = fixture.makeLedger()
  for (const [id, user] of [['sup1', SUP], ['sup2', SUP2]]) {
    const state = acked.resolve(user, now + 4)
    assert.deepEqual(state.sites, ['site-a'])
    assert.deepEqual(state.grants, ['support'])
    assert.equal(state.pendingRevocation, false)
    assert.equal(acked.authorityLossHistory(id).length, 1)
  }
})

test('legacy support-only audit proof quarantines only removed sites and fails closed when ambiguous', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
    { id: 'sup2', label: 'Support Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup2-sub' },
    { id: 'sup3', label: 'Support Three', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup3-sub' },
  ]
  const fixture = setup({ members })
  const { db } = fixture
  const now = Date.now() + 100_000
  const insertAssignment = (id, subject) => db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', id, 'delegate', JSON.stringify(['site-a', 'site-b']), JSON.stringify([]),
    JSON.stringify(['support']), now + 50_000, 1, 'idp', subject, 0,
  )
  const insertAudit = (id, afterSites, at) => db.prepare(`
    INSERT INTO access_ledger_audit
      (organization_id, actor_id, actor_issuer, actor_subject, action,
       target_id, version, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'admin1', 'idp', 'admin-sub', 'access.set', id, 1,
    JSON.stringify({
      before: {
        role: 'viewer', sites: ['site-a', 'site-b'], devices: [], grants: [],
        until: null, version: 0, pendingRevocation: false,
      },
      requested: {
        role: 'delegate', sites: afterSites, devices: [], grants: ['support'], until: now + 50_000,
      },
      after: {
        role: 'delegate', sites: afterSites, devices: [], grants: ['support'],
        until: now + 50_000, version: 1, pendingRevocation: true,
      },
    }),
    at,
  )
  const insertLoss = (id, at) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', id, 1, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'], grants: [], devices: [],
  }), at)

  insertAssignment('sup1', 'sup-sub')
  insertAudit('sup1', ['site-a'], now)
  insertLoss('sup1', now)
  insertAssignment('sup2', 'sup2-sub')
  insertAudit('sup2', ['site-a', 'site-b'], now)
  insertLoss('sup2', now)
  insertAssignment('sup3', 'sup3-sub')
  insertAudit('sup3', ['site-a'], now)
  insertAudit('sup3', ['site-a'], now)
  insertLoss('sup3', now)

  const migrated = fixture.makeLedger()
  const sup1 = migrated.resolve({ id: 'sup1', issuer: 'idp', subject: 'sup-sub' }, now + 1)
  assert.equal(sup1.role, 'delegate')
  assert.deepEqual(sup1.sites, ['site-a'])
  assert.deepEqual(sup1.grants, ['support'])
  assert.equal(sup1.pendingRevocation, true)
  assert.deepEqual(
    JSON.parse(db.prepare(`
      SELECT sites_json FROM access_ledger_assignments
      WHERE organization_id = ? AND member_id = ?
    `).get('org-1', 'sup1').sites_json),
    ['site-a'],
  )

  const sup2 = migrated.resolve({ id: 'sup2', issuer: 'idp', subject: 'sup2-sub' }, now + 1)
  assert.equal(sup2.role, 'delegate')
  assert.deepEqual(sup2.sites, ['site-a', 'site-b'])
  assert.deepEqual(sup2.grants, ['support'])
  assert.equal(sup2.pendingRevocation, true)

  const sup3 = migrated.resolve({ id: 'sup3', issuer: 'idp', subject: 'sup3-sub' }, now + 1)
  assert.equal(sup3.role, 'delegate')
  assert.deepEqual(sup3.sites, [])
  assert.deepEqual(sup3.grants, ['support'])
  assert.equal(sup3.pendingRevocation, true)

  const reopened = fixture.makeLedger()
  assert.deepEqual(reopened.resolve({ id: 'sup1', issuer: 'idp', subject: 'sup-sub' }, now + 2).sites, ['site-a'])
  assert.deepEqual(reopened.resolve({ id: 'sup2', issuer: 'idp', subject: 'sup2-sub' }, now + 2).sites, ['site-a', 'site-b'])
  assert.deepEqual(reopened.resolve({ id: 'sup3', issuer: 'idp', subject: 'sup3-sub' }, now + 2).sites, [])
  for (const id of ['sup1', 'sup2', 'sup3']) {
    assert.equal(reopened.authorityLossHistory(id).length, 1)
  }
})

test('combined reports and support narrowing stays distinct and never drops retained reports or grants', () => {
  const members = [
    ...baseMembers(),
    { id: 'both1', label: 'Both One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'both-sub' },
    { id: 'both2', label: 'Both Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'both2-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const BOTH = { id: 'both1', issuer: 'idp', subject: 'both-sub' }
  const BOTH2 = { id: 'both2', issuer: 'idp', subject: 'both2-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'both1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports', 'support'],
  }, now)
  assert.equal(ledger.resolve(BOTH, now).pendingRevocation, false)

  const shrunkMembers = members.map(member => (
    member.id === 'both1' ? { ...member, sites: ['site-a'] } : member
  ))
  const shrunk = fixture.makeLedger({ members: shrunkMembers })
  const narrowed = shrunk.resolve(BOTH, now + 1)
  assert.equal(narrowed.role, 'delegate')
  assert.deepEqual(narrowed.sites, ['site-a'])
  assert.deepEqual(narrowed.grants, ['reports', 'support'])
  assert.equal(narrowed.pendingRevocation, true)
  const losses = shrunk.authorityLossHistory('both1')
  assert.equal(losses.length, 1)
  assert.deepEqual({
    memberId: losses[0].memberId,
    version: losses[0].version,
    cause: losses[0].cause,
    lostRights: losses[0].lostRights,
  }, {
    memberId: 'both1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: [] },
  })
  const stored = db.prepare(`
    SELECT lost_json FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'both1')
  assert.deepEqual(JSON.parse(stored.lost_json), {
    sites: ['site-b'],
    grants: [],
    devices: [],
    readSites: ['site-b'],
    supportSites: ['site-b'],
  })
  shrunk.confirmRevocation({ id: 'both1', version: 1, receiptId: 'r-both', at: losses[0].at }, now + 2)
  const restored = fixture.makeLedger({ members })
  const restoredState = restored.resolve(BOTH, now + 3)
  assert.deepEqual(restoredState.sites, ['site-a'])
  assert.deepEqual(restoredState.grants, ['reports', 'support'])
  assert.equal(restoredState.pendingRevocation, false)
  assert.equal(restored.authorityLossHistory('both1').length, 1)
  const repeated = fixture.makeLedger({ members: shrunkMembers })
  assert.deepEqual(repeated.resolve(BOTH, now + 4).sites, ['site-a'])
  assert.equal(repeated.authorityLossHistory('both1').length, 1)

  ledger.execute(ADMIN, 'access.set', {
    id: 'both2',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports', 'support'],
  }, now)
  ledger.execute(ADMIN, 'access.set', {
    id: 'both2',
    version: 1,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['reports'],
  }, now + 10)
  const dropped = ledger.resolve(BOTH2, now + 11)
  assert.equal(dropped.role, 'delegate')
  assert.deepEqual(dropped.sites, ['site-a', 'site-b'])
  assert.deepEqual(dropped.grants, ['reports'])
  assert.equal(dropped.pendingRevocation, true)
  const dropHistory = ledger.authorityLossHistory('both2')
  assert.equal(dropHistory.length, 1)
  assert.deepEqual(dropHistory[0].lostRights, {
    sites: ['site-a', 'site-b'],
    grants: ['support'],
    devices: [],
  })
  const storedDrop = db.prepare(`
    SELECT lost_json FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'both2')
  assert.deepEqual(JSON.parse(storedDrop.lost_json), {
    sites: ['site-a', 'site-b'],
    grants: ['support'],
    devices: [],
    readSites: [],
    supportSites: ['site-a', 'site-b'],
  })
  ledger.confirmRevocation({ id: 'both2', version: 2, receiptId: 'r-both2', at: now + 10 }, now + 12)
  const reopened = fixture.makeLedger({ members })
  const reopenedBoth2 = reopened.resolve(BOTH2, now + 13)
  assert.equal(reopenedBoth2.role, 'delegate')
  assert.deepEqual(reopenedBoth2.sites, ['site-a', 'site-b'])
  assert.deepEqual(reopenedBoth2.grants, ['reports'])
  assert.equal(reopenedBoth2.pendingRevocation, false)
  assert.equal(reopened.authorityLossHistory('both2').length, 1)
})

test('new viewer-to-support-only delegate loss encodes read and empty support loss across admin departure', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const SUP = { id: 'sup1', issuer: 'idp', subject: 'sup-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'sup1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: now + 50_000,
    grants: ['support'],
  }, now)
  const rows = db.prepare(`
    SELECT version, lost_json
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
    ORDER BY id
  `).all('org-1', 'sup1')
  assert.equal(rows.length, 1)
  assert.equal(rows[0].version, 1)
  assert.deepEqual(JSON.parse(rows[0].lost_json), {
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: [],
    readSites: ['site-a', 'site-b'],
    supportSites: [],
  })
  assert.equal(ledger.resolve(SUP, now + 1).pendingRevocation, true)
  ledger.confirmRevocation({ id: 'sup1', version: 1, receiptId: 'r-sup-read', at: now }, now + 1)
  assert.equal(ledger.resolve(SUP, now + 2).pendingRevocation, false)

  const withoutAdmin = members.filter(member => member.id !== 'admin1')
  const restarted = fixture.makeLedger({ members: withoutAdmin })
  const state = restarted.resolve(SUP, now + 3)
  assert.equal(state.role, 'delegate')
  assert.deepEqual(state.sites, ['site-a', 'site-b'])
  assert.deepEqual(state.grants, ['support'])
  assert.equal(state.pendingRevocation, false)
  assert.equal(restarted.authorityLossHistory('sup1').length, 1)
})

test('proven legacy support classification persists transactionally across restarts after admin departs', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
  ]
  const fixture = setup({ members })
  const { db } = fixture
  const now = Date.now() + 100_000
  const SUP = { id: 'sup1', issuer: 'idp', subject: 'sup-sub' }
  db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'sup1', 'delegate', JSON.stringify(['site-a', 'site-b']), JSON.stringify([]),
    JSON.stringify(['support']), now + 50_000, 1, 'idp', 'sup-sub', 0,
  )
  db.prepare(`
    INSERT INTO access_ledger_audit
      (organization_id, actor_id, actor_issuer, actor_subject, action,
       target_id, version, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'admin1', 'idp', 'admin-sub', 'access.set', 'sup1', 1,
    JSON.stringify({
      before: {
        role: 'viewer', sites: ['site-a', 'site-b'], devices: [], grants: [],
        until: null, version: 0, pendingRevocation: false,
      },
      requested: {
        role: 'delegate', sites: ['site-a', 'site-b'], devices: [], grants: ['support'],
        until: now + 50_000,
      },
      after: {
        role: 'delegate', sites: ['site-a', 'site-b'], devices: [], grants: ['support'],
        until: now + 50_000, version: 1, pendingRevocation: true,
      },
    }),
    now,
  )
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'sup1', 1, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'], grants: [], devices: [],
  }), now)

  db.exec(`
    CREATE TRIGGER fail_legacy_classification
    BEFORE UPDATE ON access_ledger_authority_loss
    BEGIN
      SELECT RAISE(ABORT, 'classification-fail');
    END
  `)
  assert.throws(() => fixture.makeLedger(), /classification-fail/)
  const rolledBack = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'sup1')
  assert.deepEqual(JSON.parse(rolledBack.sites_json), ['site-a', 'site-b'])
  assert.equal(rolledBack.pending_revocation, 0)
  const classificationBefore = db.prepare(`
    SELECT legacy_classification
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'sup1')
  assert.equal(classificationBefore.legacy_classification, null)
  db.exec('DROP TRIGGER fail_legacy_classification')

  const proven = fixture.makeLedger()
  const classificationRow = db.prepare(`
    SELECT legacy_classification, lost_json
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'sup1')
  assert.deepEqual(JSON.parse(classificationRow.lost_json), {
    sites: ['site-a', 'site-b'], grants: [], devices: [],
  })
  assert.deepEqual(JSON.parse(classificationRow.legacy_classification), {
    readSites: ['site-a', 'site-b'],
    supportSites: [],
    removedSites: [],
  })
  const provenState = proven.resolve(SUP, now + 1)
  assert.deepEqual(provenState.sites, ['site-a', 'site-b'])
  assert.deepEqual(provenState.grants, ['support'])
  assert.equal(provenState.pendingRevocation, true)

  const withoutAdmin = members.filter(member => member.id !== 'admin1')
  const departed = fixture.makeLedger({ members: withoutAdmin })
  const departedState = departed.resolve(SUP, now + 2)
  assert.deepEqual(departedState.sites, ['site-a', 'site-b'])
  assert.deepEqual(departedState.grants, ['support'])
  assert.equal(departedState.pendingRevocation, true)
  assert.equal(departed.authorityLossHistory('sup1').length, 1)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 0)
})

test('employee identity removal without readActive records all pinned devices and outage never quarantines pins', () => {
  const fixture = setup()
  const { db, ledger, devices, sites } = fixture
  const now = Date.now() + 100_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-emp-init', at: now }, now)
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, false)

  const outage = createAccessLedger({
    db,
    organizationId: 'org-1',
    members: baseMembers(),
    sites,
    devices,
    readActive: () => {
      throw new Error('active-source-outage')
    },
  })
  assert.ok(outage)
  const duringOutage = db.prepare(`
    SELECT devices_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(duringOutage.devices_json).map(pin => pin.id), ['dev-a1', 'dev-b1'])
  assert.equal(duringOutage.pending_revocation, 0)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'binding-change'
  `).get('org-1', 'emp1').count, 0)

  const withoutEmployee = baseMembers().filter(member => member.id !== 'emp1')
  const removed = createAccessLedger({
    db,
    organizationId: 'org-1',
    members: withoutEmployee,
    sites,
    devices,
  })
  const identityLosses = removed.authorityLossHistory('emp1')
    .filter(entry => entry.cause === 'identity-change')
  assert.equal(identityLosses.length, 1)
  assert.deepEqual(identityLosses[0].lostRights, {
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: ['dev-a1', 'dev-b1'],
  })
  const storedLoss = db.prepare(`
    SELECT lost_json
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'identity-change'
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(storedLoss.lost_json), {
    sites: ['site-a', 'site-b'],
    grants: [],
    devices: ['dev-a1', 'dev-b1'],
    readSites: ['site-a', 'site-b'],
    supportSites: [],
  })
  const disabled = removed.resolve(EMPLOYEE, now + 1)
  assert.equal(disabled.role, 'disabled')
  assert.equal(disabled.pendingRevocation, true)
})

test('admin access.list exposes current-version revocation events after assignment and configured narrowing', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = Date.now() + 100_000

  const assigned = ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  const assignedEntry = memberEntry(assigned, 'viewer1')
  assert.deepEqual(assignedEntry.revocationEvents, [{
    at: now,
    version: 1,
    cause: 'assignment-change',
    siteCount: 1,
    deviceCount: 0,
    grantCount: 0,
  }])
  const listed = ledger.execute(ADMIN, 'access.list', {}, now)
  assert.deepEqual(memberEntry(listed, 'viewer1').revocationEvents, assignedEntry.revocationEvents)
  assert.equal(memberEntry(listed, 'viewer1').pendingRevocation, true)
  assert.equal(Object.hasOwn(memberEntry(listed, 'admin1'), 'revocationEvents'), false)

  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-emp-init', at: now }, now)
  const receiptsBefore = db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count
  const sweepStart = Date.now()
  const reduced = fixture.makeLedger({
    members: baseMembers().map(member => (
      member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
    )),
  })
  const sweepEnd = Date.now()
  const narrowedList = reduced.execute(ADMIN, 'access.list', {}, now + 1)
  const empEntry = memberEntry(narrowedList, 'emp1')
  assert.equal(empEntry.pendingRevocation, true)
  assert.equal(empEntry.revocationEvents.length, 2)
  const narrowingEvent = empEntry.revocationEvents[0]
  assert.equal(narrowingEvent.version, 1)
  assert.equal(narrowingEvent.cause, 'assignment-change')
  assert.equal(narrowingEvent.siteCount, 1)
  assert.equal(narrowingEvent.deviceCount, 1)
  assert.equal(narrowingEvent.grantCount, 0)
  assert.ok(narrowingEvent.at >= sweepStart && narrowingEvent.at <= sweepEnd)
  assert.deepEqual(empEntry.revocationEvents[1], {
    at: now,
    version: 1,
    cause: 'assignment-change',
    siteCount: 2,
    deviceCount: 0,
    grantCount: 0,
  })
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, receiptsBefore)
  assert.equal(reduced.resolve(EMPLOYEE, now + 2).pendingRevocation, true)
  assert.equal(reduced.authorityLossHistory('viewer1').length, 1)
})

test('revocation events are admin list-only and never exposed via access.self or viewer resolution', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 50_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  const selfDto = ledger.execute(VIEWER, 'access.self', {}, now)
  assert.equal(Object.hasOwn(selfDto, 'revocationEvents'), false)
  assert.equal(Object.hasOwn(ledger.resolve(VIEWER, now), 'revocationEvents'), false)
  assert.throws(() => ledger.execute(VIEWER, 'access.list', {}, now), isError(403, 'access-denied'))
  assert.equal(Object.hasOwn(ledger.execute(ADMIN, 'access.self', {}, now), 'revocationEvents'), false)
  const list = ledger.execute(ADMIN, 'access.list', {}, now)
  assert.equal(memberEntry(list, 'viewer1').revocationEvents.length, 1)
  assert.equal(memberEntry(list, 'viewer1').pendingRevocation, true)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 0)
})

test('changed or replaced identity never leaks old revocation events into admin list', () => {
  const fixture = setup()
  const { ledger } = fixture
  const now = 60_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1').revocationEvents.length, 1)

  const rotatedMembers = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, subject: 'viewer-sub-rotated' } : member
  ))
  const rotated = fixture.makeLedger({ members: rotatedMembers })
  const NEW_VIEWER = { id: 'viewer1', issuer: 'idp', subject: 'viewer-sub-rotated' }
  const changedList = rotated.execute(ADMIN, 'access.list', {}, now)
  const changedEntry = memberEntry(changedList, 'viewer1')
  assert.equal(changedEntry.role, 'disabled')
  assert.equal(Object.hasOwn(changedEntry, 'revocationEvents'), false)
  const changedJson = JSON.stringify(changedList)
  for (const secret of ['idp', 'viewer-sub', 'viewer-sub-rotated']) {
    assert.equal(changedJson.includes(secret), false)
  }

  const rebound = rotated.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'viewer',
    sites: ['site-b'],
    devices: [],
    until: null,
    grants: [],
  }, now + 1)
  const reboundEntry = memberEntry(rebound, 'viewer1')
  assert.equal(reboundEntry.version, 2)
  assert.equal(Object.hasOwn(reboundEntry, 'revocationEvents'), false)
  assert.equal(rotated.resolve(NEW_VIEWER, now + 2).role, 'viewer')
  assert.equal(rotated.authorityLossHistory('viewer1').length, 2)
})

test('legacy ambiguous or malformed loss records are omitted instead of fabricating zero counts', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 70_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  const deleteLosses = () => db.prepare(`
    DELETE FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND version = ?
  `).run('org-1', 'viewer1', 1)
  const insertLoss = (cause, lostJson, at) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, cause, lostJson, at)

  deleteLosses()
  assert.equal(
    Object.hasOwn(memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1'), 'revocationEvents'),
    false,
  )

  insertLoss('assignment-change', 'not-json', now + 1)
  insertLoss('assignment-change', JSON.stringify({ sites: ['site-a'] }), now + 2)
  assert.equal(
    Object.hasOwn(memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1'), 'revocationEvents'),
    false,
  )

  deleteLosses()
  insertLoss('assignment-change-after-correction', JSON.stringify({
    sites: ['site-a', 'site-a', 'site-b'],
    grants: ['reports', 'reports'],
    devices: ['dev-a1', 'dev-a1'],
  }), now + 3)
  assert.deepEqual(memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1').revocationEvents, [{
    at: now + 3,
    version: 1,
    cause: 'assignment-change',
    siteCount: 2,
    deviceCount: 1,
    grantCount: 1,
  }])

  deleteLosses()
  insertLoss('legacy-other', JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }), now + 4)
  insertLoss('expiry', JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }), Number.MAX_SAFE_INTEGER)
  assert.equal(
    Object.hasOwn(memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1'), 'revocationEvents'),
    false,
  )
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 1)
})

test('revocation events stay bounded to the latest four valid records and expose expiry losses', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const listed = ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(listed, 'viewer1').revocationEvents.length, 1)
  const insertLoss = (suffix, at) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'assignment-change', JSON.stringify({
    sites: [`site-${suffix}`], grants: [], devices: [],
  }), at)
  for (let index = 1; index <= 6; index += 1) insertLoss(`extra-${index}`, now + index)
  const bounded = memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1').revocationEvents
  assert.equal(bounded.length, 4)
  assert.deepEqual(bounded.map(event => event.at), [now + 6, now + 5, now + 4, now + 3])
  for (const event of bounded) {
    assert.deepEqual(Object.keys(event).sort(), [
      'at', 'cause', 'deviceCount', 'grantCount', 'siteCount', 'version',
    ])
    assert.equal(event.cause, 'assignment-change')
    assert.equal(event.version, 1)
    assert.equal(event.siteCount, 1)
    assert.equal(event.deviceCount, 0)
    assert.equal(event.grantCount, 0)
  }

  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 1,
    role: 'delegate',
    sites: ['site-b'],
    devices: [],
    until: now + 25_000,
    grants: ['reports'],
  }, now)
  const expiredAt = now + 25_000
  const expiredEntry = memberEntry(ledger.execute(ADMIN, 'access.list', {}, expiredAt), 'viewer1')
  assert.equal(expiredEntry.role, 'disabled')
  assert.equal(expiredEntry.pendingRevocation, true)
  assert.equal(expiredEntry.revocationEvents.length, 2)
  assert.deepEqual(expiredEntry.revocationEvents[0], {
    at: expiredAt,
    version: 2,
    cause: 'expiry',
    siteCount: 1,
    deviceCount: 0,
    grantCount: 1,
  })
  assert.equal(expiredEntry.revocationEvents[1].cause, 'assignment-change')
  assert.equal(expiredEntry.revocationEvents[1].at, now)
  assert.equal(db.prepare('SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 0)
  assert.equal(ledger.resolve(VIEWER, expiredAt + 1).pendingRevocation, true)
  assert.ok(ledger.authorityLossHistory('viewer1').length >= 2)
})

test('config-promoted admin suppresses stale profile revocation events for the same identity', () => {
  const members = [
    ...baseMembers(),
    { id: 'promote1', label: 'Promote One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'promote-sub' },
  ]
  const fixture = setup({ members })
  const { ledger } = fixture
  const now = 90_000
  const PROMOTE = { id: 'promote1', issuer: 'idp', subject: 'promote-sub' }
  const assigned = ledger.execute(ADMIN, 'access.set', {
    id: 'promote1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  assert.equal(memberEntry(assigned, 'promote1').revocationEvents.length, 1)

  const promoted = fixture.makeLedger({
    members: members.map(member => (
      member.id === 'promote1' ? { ...member, role: 'admin' } : member
    )),
  })
  const promotedState = promoted.resolve(PROMOTE, now + 1)
  assert.equal(promotedState.role, 'admin')
  assert.equal(promotedState.version, 0)
  const listed = promoted.execute(ADMIN, 'access.list', {}, now + 1)
  const entry = memberEntry(listed, 'promote1')
  assert.equal(entry.role, 'admin')
  assert.equal(entry.version, 0)
  assert.equal(entry.pendingRevocation, false)
  assert.equal(Object.hasOwn(entry, 'revocationEvents'), false)
})

test('corrected legacy revocation events use validated classification counts and accept timestamp zero', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 80_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  const clearLosses = () => db.prepare(`
    DELETE FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND version = ?
  `).run('org-1', 'viewer1', 1)
  const insertLoss = (cause, lostJson, at, classification = null) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at, legacy_classification)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, cause, lostJson, at, classification)
  const listEntry = () => memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1')

  clearLosses()
  insertLoss(
    'assignment-change',
    JSON.stringify({ sites: ['site-a', 'site-b', 'site-c'], grants: ['reports'], devices: ['dev-a1'] }),
    0,
    JSON.stringify({ readSites: ['site-b'], supportSites: ['site-a', 'site-b'], removedSites: ['site-b'] }),
  )
  const corrected = listEntry()
  assert.deepEqual(corrected.revocationEvents, [{
    at: 0,
    version: 1,
    cause: 'assignment-change',
    siteCount: 2,
    deviceCount: 1,
    grantCount: 1,
  }])
  assert.deepEqual(Object.keys(corrected.revocationEvents[0]).sort(), [
    'at', 'cause', 'deviceCount', 'grantCount', 'siteCount', 'version',
  ])

  clearLosses()
  insertLoss('assignment-change', JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }), now + 1, '{bad')
  assert.equal(Object.hasOwn(listEntry(), 'revocationEvents'), false)

  clearLosses()
  insertLoss(
    'assignment-change',
    JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }),
    now + 2,
    JSON.stringify({ readSites: ['site-a', 'site-b'], supportSites: [], removedSites: [] }),
  )
  assert.equal(Object.hasOwn(listEntry(), 'revocationEvents'), false)

  clearLosses()
  insertLoss(
    'assignment-change',
    JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }),
    now + 3,
    JSON.stringify({ readSites: [], supportSites: [], removedSites: [] }),
  )
  assert.equal(Object.hasOwn(listEntry(), 'revocationEvents'), false)

  clearLosses()
  insertLoss(
    'expiry',
    JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }),
    now + 4,
    JSON.stringify({ readSites: ['site-a'], supportSites: [], removedSites: [] }),
  )
  assert.equal(Object.hasOwn(listEntry(), 'revocationEvents'), false)

  clearLosses()
  insertLoss(
    'assignment-change',
    JSON.stringify({ sites: ['site-a'], grants: [], devices: [] }),
    now + 5,
    JSON.stringify({ readSites: ['site-a'], supportSites: [] }),
  )
  assert.equal(Object.hasOwn(listEntry(), 'revocationEvents'), false)
})

test('revocation events reject mixed malformed arrays while normalizing legitimate duplicates', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 85_000
  ledger.execute(ADMIN, 'access.set', {
    id: 'viewer1',
    version: 0,
    role: 'viewer',
    sites: ['site-a'],
    devices: [],
    until: null,
    grants: [],
  }, now)
  const clearLosses = () => db.prepare(`
    DELETE FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND version = ?
  `).run('org-1', 'viewer1', 1)
  const insertLoss = (lostJson, at) => db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'assignment-change', lostJson, at)
  const listEntry = () => memberEntry(ledger.execute(ADMIN, 'access.list', {}, now), 'viewer1')

  const malformedCases = [
    JSON.stringify({ sites: ['site-a', 7], grants: [], devices: [] }),
    JSON.stringify({ sites: ['site-a', ''], grants: [], devices: [] }),
    JSON.stringify({ sites: ['site-a'], grants: ['reports', 3], devices: [] }),
    JSON.stringify({ sites: ['site-a'], grants: [], devices: ['dev-a1', null] }),
    JSON.stringify({ sites: ['site-a'], supportSites: ['site-a', 5], grants: [], devices: [] }),
    JSON.stringify({
      sites: ['site-a'], readSites: ['site-a', 1], supportSites: [], grants: [], devices: [],
    }),
    JSON.stringify({
      sites: ['site-a'], readSites: ['site-a'], supportSites: ['site-a', ''], grants: [], devices: [],
    }),
  ]
  for (const [index, lostJson] of malformedCases.entries()) {
    clearLosses()
    insertLoss(lostJson, now + 1 + index)
    assert.equal(Object.hasOwn(listEntry(), 'revocationEvents'), false)
  }

  clearLosses()
  insertLoss(JSON.stringify({
    sites: ['site-a', 'site-a', 'site-b'],
    grants: ['reports', 'reports'],
    devices: ['dev-a1', 'dev-a1'],
  }), now + 20)
  assert.deepEqual(listEntry().revocationEvents, [{
    at: now + 20,
    version: 1,
    cause: 'assignment-change',
    siteCount: 2,
    deviceCount: 1,
    grantCount: 1,
  }])

  clearLosses()
  insertLoss(JSON.stringify({
    sites: ['site-a', 'site-b'],
    readSites: ['site-a', 'site-a'],
    supportSites: ['site-b', 'site-b'],
    grants: [],
    devices: [],
  }), now + 21)
  assert.deepEqual(listEntry().revocationEvents, [{
    at: now + 21,
    version: 1,
    cause: 'assignment-change',
    siteCount: 2,
    deviceCount: 0,
    grantCount: 0,
  }])
})

test('acknowledged legacy canonical expiry stays acknowledged across reopen without duplicate loss', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 100_000
  const expiry = now + 1000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }
  const SUP = { id: 'sup1', issuer: 'idp', subject: 'sup-sub' }

  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: expiry,
    grants: ['reports'],
  }, now)
  ledger.execute(ADMIN, 'access.set', {
    id: 'sup1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: expiry,
    grants: ['support'],
  }, now)
  ledger.confirmRevocation({ id: 'sup1', version: 1, receiptId: 'r-sup-init', at: now }, now)

  const insertLegacyExpiry = (memberId, lost, receiptId) => {
    db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', memberId, 1, 'expiry', JSON.stringify(lost), expiry)
    const loss = db.prepare(`
      SELECT MAX(id) AS id
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND cause = 'expiry'
    `).get('org-1', memberId)
    db.prepare(`
      UPDATE access_ledger_assignments
      SET pending_revocation = 0
      WHERE organization_id = ? AND member_id = ?
    `).run('org-1', memberId)
    db.prepare(`
      INSERT INTO access_ledger_revocation_receipts
        (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', receiptId, memberId, 1, expiry, loss.id)
  }
  insertLegacyExpiry('del1', { sites: ['site-a', 'site-b'], grants: ['reports'], devices: [] }, 'r-legacy-del')
  insertLegacyExpiry('sup1', { sites: ['site-a', 'site-b'], grants: ['support'], devices: [] }, 'r-legacy-sup')

  const reopened = fixture.makeLedger()
  assert.equal(reopened.resolve(DEL, expiry + 10).role, 'disabled')
  assert.equal(reopened.resolve(DEL, expiry + 10).pendingRevocation, false)
  assert.equal(reopened.resolve(SUP, expiry + 10).role, 'disabled')
  assert.equal(reopened.resolve(SUP, expiry + 10).pendingRevocation, false)
  for (const memberId of ['del1', 'sup1']) {
    const lossCount = db.prepare(`
      SELECT COUNT(*) AS count
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND cause = 'expiry'
    `).get('org-1', memberId).count
    assert.equal(lossCount, 1)
  }
  assert.equal(reopened.authorityLossHistory('del1').filter(entry => entry.cause === 'expiry').length, 1)
  assert.equal(reopened.authorityLossHistory('sup1').filter(entry => entry.cause === 'expiry').length, 1)

  const reopenedAgain = fixture.makeLedger()
  assert.equal(reopenedAgain.resolve(DEL, expiry + 20).pendingRevocation, false)
  assert.equal(reopenedAgain.resolve(SUP, expiry + 20).pendingRevocation, false)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND cause = 'expiry'
  `).get('org-1').count, 2)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_revocation_receipts
    WHERE organization_id = ? AND receipt_id IN (?, ?)
  `).get('org-1', 'r-legacy-del', 'r-legacy-sup').count, 2)
})

test('unconfirmed legacy canonical expiry stays pending without duplicate until confirmed', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 120_000
  const expiry = now + 1000
  const DEL = { id: 'del1', issuer: 'idp', subject: 'del-sub' }
  ledger.execute(ADMIN, 'access.set', {
    id: 'del1',
    version: 0,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: expiry,
    grants: ['reports'],
  }, now)
  db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'del1', 1, 'expiry',
    JSON.stringify({ sites: ['site-a', 'site-b'], grants: ['reports'], devices: [] }),
    expiry,
  )
  db.prepare(`
    UPDATE access_ledger_assignments
    SET pending_revocation = 1
    WHERE organization_id = ? AND member_id = ?
  `).run('org-1', 'del1')
  const lossCount = () => db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'expiry'
  `).get('org-1', 'del1').count
  assert.equal(lossCount(), 1)

  const reopened = fixture.makeLedger()
  assert.equal(reopened.resolve(DEL, expiry + 10).pendingRevocation, true)
  assert.equal(lossCount(), 1)
  assert.equal(reopened.authorityLossHistory('del1').filter(entry => entry.cause === 'expiry').length, 1)

  const repeated = fixture.makeLedger()
  assert.equal(repeated.resolve(DEL, expiry + 20).pendingRevocation, true)
  assert.equal(lossCount(), 1)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_revocation_receipts
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'del1').count, 0)

  repeated.confirmRevocation({
    id: 'del1', version: 1, receiptId: 'r-exp-ack', at: expiry,
  }, expiry + 30)
  const confirmed = fixture.makeLedger()
  assert.equal(confirmed.resolve(DEL, expiry + 40).pendingRevocation, false)
  assert.equal(lossCount(), 1)
})

test('distinct noncanonical malformed and newer-profile expiry losses are not suppressed', () => {
  const members = [
    ...baseMembers(),
    { id: 'del1', label: 'Delegate One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del-sub' },
    { id: 'del2', label: 'Delegate Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del2-sub' },
    { id: 'del3', label: 'Delegate Three', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del3-sub' },
    { id: 'del4', label: 'Delegate Four', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'del4-sub' },
  ]
  const fixture = setup({ members })
  const { db, ledger } = fixture
  const now = Date.now() + 140_000
  const expiry = now + 1000
  const makeDelegate = id => {
    ledger.execute(ADMIN, 'access.set', {
      id,
      version: 0,
      role: 'delegate',
      sites: ['site-a', 'site-b'],
      devices: [],
      until: expiry,
      grants: ['reports'],
    }, now)
  }
  const acknowledgeLegacy = (id, lostJson, receiptId) => {
    db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', id, 1, 'expiry', lostJson, expiry)
    const loss = db.prepare(`
      SELECT MAX(id) AS id
      FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ? AND cause = 'expiry'
    `).get('org-1', id)
    db.prepare(`
      UPDATE access_ledger_assignments
      SET pending_revocation = 0
      WHERE organization_id = ? AND member_id = ?
    `).run('org-1', id)
    db.prepare(`
      INSERT INTO access_ledger_revocation_receipts
        (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', receiptId, id, 1, expiry, loss.id)
  }
  const expiryCount = id => db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'expiry'
  `).get('org-1', id).count

  // Distinct legacy content is not suppressed and needs a fresh receipt.
  makeDelegate('del1')
  acknowledgeLegacy(
    'del1',
    JSON.stringify({ sites: ['site-b'], grants: ['reports'], devices: [] }),
    'r-distinct',
  )
  const distinct = fixture.makeLedger().resolve({ id: 'del1', issuer: 'idp', subject: 'del-sub' }, expiry + 10)
  assert.equal(distinct.role, 'disabled')
  assert.equal(distinct.pendingRevocation, true)
  assert.equal(expiryCount('del1'), 2)
  const distinctReopened = fixture.makeLedger()
  assert.throws(
    () => distinctReopened.confirmRevocation({
      id: 'del1', version: 1, receiptId: 'r-distinct', at: expiry,
    }, expiry + 11),
    isError(409, 'access-receipt-stale'),
  )

  // Non-canonical legacy serialization (unsorted arrays) is not trusted for suppression.
  makeDelegate('del2')
  acknowledgeLegacy(
    'del2',
    JSON.stringify({ sites: ['site-b', 'site-a'], grants: ['reports'], devices: [] }),
    'r-noncanonical',
  )
  assert.equal(
    fixture.makeLedger().resolve({ id: 'del2', issuer: 'idp', subject: 'del2-sub' }, expiry + 10).pendingRevocation,
    true,
  )
  assert.equal(expiryCount('del2'), 2)

  // Mixed malformed legacy arrays are not suppressed either.
  makeDelegate('del3')
  acknowledgeLegacy(
    'del3',
    JSON.stringify({ sites: ['site-a', 'site-b', 7], grants: ['reports'], devices: [] }),
    'r-malformed',
  )
  assert.equal(
    fixture.makeLedger().resolve({ id: 'del3', issuer: 'idp', subject: 'del3-sub' }, expiry + 10).pendingRevocation,
    true,
  )
  assert.equal(expiryCount('del3'), 2)

  // A legacy loss at an older version never suppresses a newer profile's expiry.
  makeDelegate('del4')
  acknowledgeLegacy(
    'del4',
    JSON.stringify({ sites: ['site-a', 'site-b'], grants: ['reports'], devices: [] }),
    'r-older-version',
  )
  ledger.execute(ADMIN, 'access.set', {
    id: 'del4',
    version: 1,
    role: 'delegate',
    sites: ['site-a', 'site-b'],
    devices: [],
    until: expiry,
    grants: ['reports'],
  }, now + 1)
  const newer = fixture.makeLedger().resolve({ id: 'del4', issuer: 'idp', subject: 'del4-sub' }, expiry + 10)
  assert.equal(newer.role, 'disabled')
  assert.equal(newer.version, 2)
  assert.equal(newer.pendingRevocation, true)
  assert.equal(expiryCount('del4'), 2)
  const newerLoss = db.prepare(`
    SELECT version, cause FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'expiry'
    ORDER BY id DESC LIMIT 1
  `).get('org-1', 'del4')
  assert.equal(newerLoss.version, 2)
})

function expectedActorKey(id, issuer, subject) {
  return createHash('sha256').update(JSON.stringify([id, issuer, subject])).digest('hex')
}

function viewerSetPayload(version, sites = ['site-a']) {
  return {
    id: 'viewer1',
    version,
    role: 'viewer',
    sites,
    devices: [],
    until: null,
    grants: [],
  }
}

test('access.set durably appends projection outbox and pending audits expose only pseudonymous fields', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_171
  const listed = ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), now)
  assert.equal(listed.auditProjectionPending, true)
  assert.equal(memberEntry(listed, 'viewer1').pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('viewer1'), [{
    memberId: 'viewer1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: [] },
    at: now,
  }])
  const audit = db.prepare('SELECT id, organization_id, action, at FROM access_ledger_audit').get()
  assert.equal(audit.organization_id, 'org-1')
  assert.equal(audit.action, 'access.set')
  assert.equal(audit.at, now)
  const outbox = db.prepare(`
    SELECT id, organization_id, projection_id FROM access_ledger_projection_outbox
  `).all()
  assert.equal(outbox.length, 1)
  assert.equal(outbox[0].id, audit.id)
  assert.equal(outbox[0].organization_id, 'org-1')
  assert.match(outbox[0].projection_id,
    /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/)

  const pending = ledger.pendingAccessAudits('org-1', 32)
  assert.deepEqual(pending, [{
    id: audit.id,
    projectionId: outbox[0].projection_id,
    org: 'org-1',
    actorKey: expectedActorKey('admin1', 'idp', 'admin-sub'),
    at: now,
  }])
  assert.deepEqual(Object.keys(pending[0]), ['id', 'projectionId', 'org', 'actorKey', 'at'])
  const exposed = JSON.stringify(pending)
  for (const secret of ['admin1', 'admin-sub', 'idp', 'viewer-sub', 'detail', 'issuer', 'subject']) {
    assert.equal(exposed.includes(secret), false)
  }
  assert.deepEqual(ledger.pendingAccessAudits('org-2', 32), [])
  assert.equal(ledger.execute(ADMIN, 'access.list', {}, now).auditProjectionPending, true)
  assert.equal(Object.hasOwn(
    ledger.execute(ADMIN, 'access.self', {}, now), 'auditProjectionPending',
  ), false)

  assert.equal(ledger.acknowledgeAccessAudits('org-1', pending), true)
  assert.deepEqual(ledger.pendingAccessAudits('org-1', 32), [])
  const afterAck = ledger.execute(ADMIN, 'access.list', {}, now)
  assert.equal(Object.hasOwn(afterAck, 'auditProjectionPending'), false)
  assert.equal(ledger.acknowledgeAccessAudits('org-1', pending), true)
  assert.deepEqual(ledger.authorityLossHistory('viewer1'), [{
    memberId: 'viewer1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: [] },
    at: now,
  }])
})

test('preexisting mandatory audits are not synthesized into the projection outbox', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  db.prepare(`
    INSERT INTO access_ledger_audit
      (organization_id, actor_id, actor_issuer, actor_subject, action,
       target_id, version, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run('org-1', 'admin1', 'idp', 'admin-sub', 'access.set', 'viewer1', 1, '{}', 1234)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 0)
  assert.deepEqual(ledger.pendingAccessAudits('org-1', 33), [])
  const reopened = fixture.makeLedger()
  assert.deepEqual(reopened.pendingAccessAudits('org-1', 33), [])
  const listed = reopened.execute(ADMIN, 'access.list', {}, 5000)
  assert.equal(Object.hasOwn(listed, 'auditProjectionPending'), false)
})

test('ignored mandatory writes and outbox failures roll back assignment, loss, audit, and projection', () => {
  const now = 1_717_171_717_172
  const payload = viewerSetPayload(0)
  const assertEmpty = db => {
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS count FROM access_ledger_assignments').get().count, 0)
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 0)
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 0)
    assert.equal(db.prepare(
      'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 0)
  }

  const ignoredInsert = setup()
  ignoredInsert.db.exec(`
    CREATE TRIGGER ignore_assignment_insert BEFORE INSERT ON access_ledger_assignments
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => ignoredInsert.ledger.execute(ADMIN, 'access.set', payload, now),
    isError(503, 'unavailable'))
  assertEmpty(ignoredInsert.db)
  assert.equal(ignoredInsert.ledger.resolve(VIEWER, now).version, 0)

  const ignoredUpdateFixture = setup()
  ignoredUpdateFixture.ledger.execute(ADMIN, 'access.set', payload, now)
  const firstPending = ignoredUpdateFixture.ledger.pendingAccessAudits('org-1', 32)
  assert.equal(ignoredUpdateFixture.ledger.acknowledgeAccessAudits('org-1', firstPending), true)
  ignoredUpdateFixture.db.exec(`
    CREATE TRIGGER ignore_assignment_update BEFORE UPDATE ON access_ledger_assignments
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => ignoredUpdateFixture.ledger.execute(
    ADMIN, 'access.set', viewerSetPayload(1, ['site-b']), now + 1,
  ), isError(503, 'unavailable'))
  const unchanged = ignoredUpdateFixture.db.prepare(`
    SELECT version, sites_json FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.equal(unchanged.version, 1)
  assert.deepEqual(JSON.parse(unchanged.sites_json), ['site-a'])
  assert.equal(ignoredUpdateFixture.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 1)
  assert.equal(ignoredUpdateFixture.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 1)
  assert.equal(ignoredUpdateFixture.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 0)

  const ignoredAudit = setup()
  ignoredAudit.db.exec(`
    CREATE TRIGGER ignore_audit_insert BEFORE INSERT ON access_ledger_audit
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => ignoredAudit.ledger.execute(ADMIN, 'access.set', payload, now),
    isError(503, 'unavailable'))
  assertEmpty(ignoredAudit.db)

  const ignoredOutbox = setup()
  ignoredOutbox.db.exec(`
    CREATE TRIGGER ignore_outbox_insert BEFORE INSERT ON access_ledger_projection_outbox
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => ignoredOutbox.ledger.execute(ADMIN, 'access.set', payload, now),
    isError(503, 'unavailable'))
  assertEmpty(ignoredOutbox.db)

  const failedOutbox = setup()
  failedOutbox.db.exec(`
    CREATE TRIGGER fail_outbox_insert BEFORE INSERT ON access_ledger_projection_outbox
    BEGIN SELECT RAISE(ABORT, 'outbox-fail'); END
  `)
  assert.throws(() => failedOutbox.ledger.execute(ADMIN, 'access.set', payload, now), /outbox-fail/)
  assertEmpty(failedOutbox.db)
  failedOutbox.db.exec('DROP TRIGGER fail_outbox_insert')
  failedOutbox.ledger.execute(ADMIN, 'access.set', payload, now)
  assert.equal(failedOutbox.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_assignments').get().count, 1)
  assert.equal(failedOutbox.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 1)
  assert.equal(failedOutbox.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 1)
  assert.equal(failedOutbox.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 1)
  assert.equal(failedOutbox.ledger.pendingAccessAudits('org-1', 32).length, 1)
})

test('projection pending and acknowledge are bounded to the same organization with atomic idempotent acknowledgements', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_173
  for (let version = 0; version < 33; version += 1) {
    ledger.execute(ADMIN, 'access.set', viewerSetPayload(version), now + version)
  }
  const allPending = ledger.pendingAccessAudits('org-1', 33)
  assert.equal(allPending.length, 33)
  assert.equal(ledger.pendingAccessAudits('org-1', 32).length, 32)
  assert.equal(ledger.pendingAccessAudits('org-1', 100).length, 33)
  assert.deepEqual(ledger.pendingAccessAudits('org-1', 0), [])
  assert.equal(ledger.pendingAccessAudits('org-1', 1).length, 1)
  for (let index = 0; index < allPending.length; index += 1) {
    assert.ok(Number.isSafeInteger(allPending[index].id) && allPending[index].id > 0)
    if (index > 0) assert.ok(allPending[index].id > allPending[index - 1].id)
  }
  const firstPage = ledger.pendingAccessAudits('org-1', 32)
  assert.deepEqual(firstPage.map(item => item.id), allPending.slice(0, 32).map(item => item.id))

  const other = createAccessLedger({
    db,
    organizationId: 'org-2',
    members: baseMembers(),
    sites: baseSites(),
    devices: baseDevices(),
    readActive: () => baseActive(),
  })
  other.execute(ADMIN, 'access.set', viewerSetPayload(0), now + 100)
  const otherPending = other.pendingAccessAudits('org-2', 33)
  assert.equal(otherPending.length, 1)
  assert.equal(otherPending[0].org, 'org-2')
  assert.deepEqual(ledger.pendingAccessAudits('org-2', 33), [])
  assert.deepEqual(other.pendingAccessAudits('org-1', 33), [])
  assert.equal(ledger.pendingAccessAudits('org-1', 33).length, 33)

  assert.throws(() => ledger.acknowledgeAccessAudits('org-2', [otherPending[0]]),
    isError(403, 'forbidden'))
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1',
    allPending.slice(0, 32).concat([allPending[0]])), isError(400, 'invalid-access-audit-ack'))
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1',
    allPending.slice(0, 32).map((item, index) => (
      index === 0 ? { ...item, org: 'org-2' } : item
    ))), isError(400, 'invalid-access-audit-ack'))
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1', [{ ...firstPage[0], extra: true }]),
    isError(400, 'invalid-access-audit-ack'))
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1', [{
    ...firstPage[0], projectionId: '00000000-0000-4000-8000-000000000000',
  }]), isError(409, 'access-audit-conflict'))
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1', [{
    ...firstPage[0], actorKey: '0'.repeat(64),
  }]), isError(409, 'access-audit-conflict'))
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1', [{
    ...firstPage[0], at: firstPage[0].at + 1,
  }]), isError(409, 'access-audit-conflict'))
  assert.equal(ledger.pendingAccessAudits('org-1', 33).length, 33)

  const batch = allPending.slice(0, 32)
  assert.equal(ledger.acknowledgeAccessAudits('org-1', batch), true)
  assert.deepEqual(ledger.pendingAccessAudits('org-1', 33).map(item => item.id),
    [allPending[32].id])
  assert.equal(ledger.acknowledgeAccessAudits('org-1', batch), true)
  assert.equal(ledger.pendingAccessAudits('org-1', 33).length, 1)
  assert.equal(ledger.acknowledgeAccessAudits('org-1', [allPending[32]]), true)
  assert.deepEqual(ledger.pendingAccessAudits('org-1', 33), [])
  assert.equal(other.pendingAccessAudits('org-2', 33).length, 1)
  assert.equal(other.acknowledgeAccessAudits('org-2', otherPending), true)
  assert.deepEqual(other.pendingAccessAudits('org-2', 33), [])
})

test('acknowledgements never drop a newer outbox record for a stale key and roll back ignored deletions', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_174
  ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), now)
  const [item] = ledger.pendingAccessAudits('org-1', 32)
  assert.equal(ledger.acknowledgeAccessAudits('org-1', [item]), true)
  const replacementProjection = '12345678-1234-4abc-8def-1234567890ab'
  assert.notEqual(replacementProjection, item.projectionId)
  db.prepare(`
    INSERT INTO access_ledger_projection_outbox (id, organization_id, projection_id)
    VALUES (?, ?, ?)
  `).run(item.id, 'org-1', replacementProjection)
  assert.equal(ledger.acknowledgeAccessAudits('org-1', [item]), true)
  assert.throws(() => ledger.acknowledgeAccessAudits('org-1', [{
    ...item, projectionId: 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',
  }]), isError(409, 'access-audit-conflict'))
  const pendingAfterStale = db.prepare(`
    SELECT id, projection_id FROM access_ledger_projection_outbox
    WHERE organization_id = ? AND id = ?
  `).get('org-1', item.id)
  assert.equal(pendingAfterStale.id, item.id)
  assert.equal(pendingAfterStale.projection_id, replacementProjection)
  assert.equal(ledger.acknowledgeAccessAudits('org-1', [{
    ...item, projectionId: replacementProjection,
  }]), true)
  assert.deepEqual(ledger.pendingAccessAudits('org-1', 32), [])
  assert.equal(ledger.acknowledgeAccessAudits('org-1', [item]), true)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_acks').get().count, 2)

  const atomic = setup()
  const now2 = 1_717_171_717_175
  atomic.ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), now2)
  atomic.ledger.execute(ADMIN, 'access.set', viewerSetPayload(1), now2 + 1)
  const items = atomic.ledger.pendingAccessAudits('org-1', 32)
  assert.equal(items.length, 2)
  atomic.db.exec(`
    CREATE TRIGGER ignore_second_outbox_delete
    BEFORE DELETE ON access_ledger_projection_outbox
    WHEN OLD.id = ${items[1].id}
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(() => atomic.ledger.acknowledgeAccessAudits('org-1', items),
    isError(503, 'unavailable'))
  assert.equal(atomic.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 2)
  assert.equal(atomic.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_acks').get().count, 0)
  assert.deepEqual(atomic.ledger.pendingAccessAudits('org-1', 32), items)
  atomic.db.exec('DROP TRIGGER ignore_second_outbox_delete')
  assert.equal(atomic.ledger.acknowledgeAccessAudits('org-1', items), true)
  assert.equal(atomic.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 0)
  assert.equal(atomic.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_acks').get().count, 2)
})

test('projection audits preserve original pseudonymous actor and time across restart and fail closed without evidence', () => {
  const dir = mkdtempSync(join(tmpdir(), 'access-ledger-projection-'))
  const file = join(dir, 'registry.sqlite')
  const now = 1_717_171_717_176
  const actorKey = expectedActorKey('admin1', 'idp', 'admin-sub')
  try {
    const firstDb = new DatabaseSync(file)
    const first = createAccessLedger({
      db: firstDb,
      organizationId: 'org-1',
      members: baseMembers(),
      sites: baseSites(),
      devices: baseDevices(),
      readActive: () => baseActive(),
    })
    first.execute(ADMIN, 'access.set', viewerSetPayload(0), now)
    const before = first.pendingAccessAudits('org-1', 32)
    assert.equal(before.length, 1)
    assert.equal(before[0].actorKey, actorKey)
    assert.equal(before[0].at, now)
    firstDb.close()

    const restartedDb = new DatabaseSync(file)
    const restarted = createAccessLedger({
      db: restartedDb,
      organizationId: 'org-1',
      members: baseMembers(),
      sites: baseSites(),
      devices: baseDevices(),
      readActive: () => baseActive(),
    })
    const after = restarted.pendingAccessAudits('org-1', 32)
    assert.deepEqual(after, before)
    assert.equal(after[0].actorKey, actorKey)
    assert.equal(after[0].at, now)
    assert.equal(restarted.execute(ADMIN, 'access.list', {}, now).auditProjectionPending, true)
    assert.equal(restarted.acknowledgeAccessAudits('org-1', after), true)
    assert.deepEqual(restarted.pendingAccessAudits('org-1', 32), [])
    assert.equal(Object.hasOwn(
      restarted.execute(ADMIN, 'access.list', {}, now), 'auditProjectionPending',
    ), false)
    restartedDb.close()
  } finally {
    rmSync(dir, { recursive: true, force: true })
  }

  const missing = setup()
  const missingNow = 1_717_171_717_177
  missing.ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), missingNow)
  const [missingItem] = missing.ledger.pendingAccessAudits('org-1', 32)
  missing.db.prepare('DELETE FROM access_ledger_audit WHERE id = ?').run(missingItem.id)
  assert.throws(() => missing.ledger.pendingAccessAudits('org-1', 32),
    isError(503, 'audit-projection-pending'))
  assert.throws(() => missing.ledger.acknowledgeAccessAudits('org-1', [missingItem]),
    isError(503, 'audit-projection-pending'))
  assert.equal(missing.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 1)

  const wrongOrg = setup()
  const wrongOrgNow = 1_717_171_717_178
  wrongOrg.ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), wrongOrgNow)
  const [wrongOrgItem] = wrongOrg.ledger.pendingAccessAudits('org-1', 32)
  wrongOrg.db.prepare(`
    UPDATE access_ledger_audit SET organization_id = ? WHERE id = ?
  `).run('org-2', wrongOrgItem.id)
  assert.throws(() => wrongOrg.ledger.pendingAccessAudits('org-1', 32),
    isError(503, 'audit-projection-pending'))
  assert.throws(() => wrongOrg.ledger.acknowledgeAccessAudits('org-1', [wrongOrgItem]),
    isError(503, 'audit-projection-pending'))
  assert.equal(wrongOrg.db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 1)
})

test('ignored authority loss inserts fail 503 and roll back assignment, audit, and outbox', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_179
  db.exec(`
    CREATE TRIGGER ignore_loss_insert BEFORE INSERT ON access_ledger_authority_loss
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(
    () => ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), now),
    isError(503, 'unavailable'),
  )
  for (const table of [
    'access_ledger_assignments',
    'access_ledger_authority_loss',
    'access_ledger_audit',
    'access_ledger_projection_outbox',
  ]) {
    assert.equal(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count, 0)
  }
  db.exec('DROP TRIGGER ignore_loss_insert')
  const listed = ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), now)
  assert.equal(memberEntry(listed, 'viewer1').version, 1)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 1)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_audit').get().count, 1)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_projection_outbox').get().count, 1)
})

test('ignored sweep loss and pending writes roll back narrowed sites and pending state', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_180
  ledger.execute(ADMIN, 'access.set', viewerSetPayload(0, ['site-a', 'site-b']), now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, false)

  const shrunk = members => members.map(member => (
    member.id === 'viewer1' ? { ...member, sites: ['site-a'] } : member
  ))

  db.exec(`
    CREATE TRIGGER ignore_loss_on_sweep BEFORE INSERT ON access_ledger_authority_loss
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(
    () => fixture.makeLedger({ members: shrunk(baseMembers()) }),
    isError(503, 'unavailable'),
  )
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 0)
  let row = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.deepEqual(JSON.parse(row.sites_json), ['site-a', 'site-b'])
  assert.equal(row.pending_revocation, 0)
  db.exec('DROP TRIGGER ignore_loss_on_sweep')

  db.exec(`
    CREATE TRIGGER ignore_pending_update BEFORE UPDATE ON access_ledger_assignments
    WHEN NEW.pending_revocation <> OLD.pending_revocation
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(
    () => fixture.makeLedger({ members: shrunk(baseMembers()) }),
    isError(503, 'unavailable'),
  )
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 0)
  row = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.deepEqual(JSON.parse(row.sites_json), ['site-a', 'site-b'])
  assert.equal(row.pending_revocation, 0)
  db.exec('DROP TRIGGER ignore_pending_update')

  const upgraded = fixture.makeLedger({ members: shrunk(baseMembers()) })
  row = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.deepEqual(JSON.parse(row.sites_json), ['site-a'])
  assert.equal(row.pending_revocation, 1)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_authority_loss').get().count, 1)
  assert.equal(upgraded.resolve(VIEWER, now + 10).pendingRevocation, true)
})

test('ignored identity invalidation fails on stale rows and accepts exact persisted proof', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_181
  ledger.execute(ADMIN, 'access.set', viewerSetPayload(0, ['site-a', 'site-b']), now)
  const rotated = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, subject: 'viewer-rotated' } : member
  ))
  db.prepare(`
    INSERT INTO access_ledger_identity_invalidations
      (organization_id, member_id, version, issuer, subject, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'old-idp', 'old-subject', now)
  db.exec(`
    CREATE TRIGGER ignore_identity_insert BEFORE INSERT ON access_ledger_identity_invalidations
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(
    () => fixture.makeLedger({ members: rotated }),
    isError(503, 'unavailable'),
  )
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_identity_invalidations
    WHERE organization_id = ? AND member_id = ? AND version = ?
      AND issuer = ? AND subject = ?
  `).get('org-1', 'viewer1', 1, 'idp', 'viewer-sub').count, 0)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'identity-change'
  `).get('org-1', 'viewer1').count, 0)
  assert.equal(db.prepare(`
    SELECT pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1').pending_revocation, 0)
  db.exec('DROP TRIGGER ignore_identity_insert')

  fixture.makeLedger({ members: rotated })
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_identity_invalidations
    WHERE organization_id = ? AND member_id = ? AND version = ?
      AND issuer = ? AND subject = ?
  `).get('org-1', 'viewer1', 1, 'idp', 'viewer-sub').count, 1)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'identity-change'
  `).get('org-1', 'viewer1').count, 1)
  assert.equal(db.prepare(`
    SELECT pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1').pending_revocation, 1)

  db.exec(`
    CREATE TRIGGER ignore_identity_exact BEFORE INSERT ON access_ledger_identity_invalidations
    BEGIN SELECT RAISE(IGNORE); END
  `)
  fixture.makeLedger({ members: rotated })
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'identity-change'
  `).get('org-1', 'viewer1').count, 1)
})

test('ignored pin quarantine rolls back recorded loss and pending without mutating memory', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_182
  ledger.execute(ADMIN, 'access.set', {
    id: 'emp1',
    version: 0,
    role: 'employee',
    sites: ['site-a', 'site-b'],
    devices: [{ id: 'dev-a1', generation: 1 }, { id: 'dev-b1', generation: 1 }],
    until: null,
    grants: [],
  }, now)
  ledger.confirmRevocation({ id: 'emp1', version: 1, receiptId: 'r-initial', at: now }, now)
  assert.equal(ledger.resolve(EMPLOYEE, now).pendingRevocation, false)

  fixture.setActive([
    { id: 'dev-a1', site: 'site-a', generation: 1, binding: 'bind-a1-new', fingerprint: 'fp-a1' },
    { id: 'dev-b1', site: 'site-b', generation: 1, binding: 'bind-b1', fingerprint: 'fp-b1' },
  ])
  db.exec(`
    CREATE TRIGGER ignore_pin_quarantine BEFORE UPDATE ON access_ledger_assignments
    WHEN NEW.devices_json <> OLD.devices_json
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(
    () => ledger.resolve(EMPLOYEE, now + 1),
    isError(503, 'unavailable'),
  )
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'binding-change'
  `).get('org-1', 'emp1').count, 0)
  const unchanged = db.prepare(`
    SELECT pending_revocation, devices_json
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.equal(unchanged.pending_revocation, 0)
  assert.deepEqual(JSON.parse(unchanged.devices_json).map(pin => pin.id), ['dev-a1', 'dev-b1'])
  db.exec('DROP TRIGGER ignore_pin_quarantine')

  const quarantined = ledger.resolve(EMPLOYEE, now + 2)
  assert.deepEqual(quarantined.devices, ['dev-b1'])
  assert.equal(quarantined.pendingRevocation, true)
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count
    FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ? AND cause = 'binding-change'
  `).get('org-1', 'emp1').count, 1)
  assert.deepEqual(JSON.parse(db.prepare(`
    SELECT devices_json
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1').devices_json).map(pin => pin.id), ['dev-b1'])
})

test('ignored receipt insert rolls back confirmation pending state', () => {
  const fixture = setup()
  const { db, ledger } = fixture
  const now = 1_717_171_717_183
  ledger.execute(ADMIN, 'access.set', viewerSetPayload(0), now)
  assert.equal(ledger.resolve(VIEWER, now).pendingRevocation, true)
  db.exec(`
    CREATE TRIGGER ignore_receipt_insert BEFORE INSERT ON access_ledger_revocation_receipts
    BEGIN SELECT RAISE(IGNORE); END
  `)
  assert.throws(
    () => ledger.confirmRevocation({ id: 'viewer1', version: 1, receiptId: 'r-ignored', at: now }, now),
    isError(503, 'unavailable'),
  )
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 0)
  assert.equal(db.prepare(`
    SELECT pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1').pending_revocation, 1)
  db.exec('DROP TRIGGER ignore_receipt_insert')
  const confirmed = ledger.confirmRevocation({
    id: 'viewer1', version: 1, receiptId: 'r-ignored', at: now,
  }, now + 1)
  assert.equal(confirmed.pendingRevocation, false)
  assert.equal(db.prepare(
    'SELECT COUNT(*) AS count FROM access_ledger_revocation_receipts').get().count, 1)
})

test('acknowledged legacy site-shrink loss is not regenerated and receipt replays after restart', () => {
  const dir = mkdtempSync(join(tmpdir(), 'access-ledger-legacy-shrink-'))
  const file = join(dir, 'registry.sqlite')
  const now = 1_717_171_717_184
  const shrunkMembers = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, sites: ['site-a'] } : member
  ))
  let db = new DatabaseSync(file)
  try {
    const first = createAccessLedger({
      db,
      organizationId: 'org-1',
      members: baseMembers(),
      sites: baseSites(),
      devices: baseDevices(),
      readActive: () => baseActive(),
    })
    first.execute(ADMIN, 'access.set', viewerSetPayload(0, ['site-a', 'site-b']), now)
    const legacyLost = JSON.stringify({ sites: ['site-b'], grants: [], devices: [] })
    const legacyWrite = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'viewer1', 1, 'assignment-change', legacyLost, now + 5)
    db.prepare(`
      INSERT INTO access_ledger_revocation_receipts
        (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'r-legacy-shrink', 'viewer1', 1, now + 5, Number(legacyWrite.lastInsertRowid))
    db.close()

    db = new DatabaseSync(file)
    const restarted = createAccessLedger({
      db,
      organizationId: 'org-1',
      members: shrunkMembers,
      sites: baseSites(),
      devices: baseDevices(),
      readActive: () => baseActive(),
    })
    const losses = db.prepare(`
      SELECT lost_json FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ?
    `).all('org-1', 'viewer1')
    assert.equal(losses.length, 1)
    assert.equal(losses[0].lost_json, legacyLost)
    const assignment = db.prepare(`
      SELECT sites_json, pending_revocation
      FROM access_ledger_assignments
      WHERE organization_id = ? AND member_id = ?
    `).get('org-1', 'viewer1')
    assert.deepEqual(JSON.parse(assignment.sites_json), ['site-a'])
    assert.equal(assignment.pending_revocation, 0)
    const state = restarted.resolve(VIEWER, now + 10)
    assert.equal(state.role, 'viewer')
    assert.deepEqual(state.sites, ['site-a'])
    assert.equal(state.pendingRevocation, false)
    assert.equal(restarted.authorityLossHistory('viewer1').length, 1)
    const replay = restarted.confirmRevocation({
      id: 'viewer1', version: 1, receiptId: 'r-legacy-shrink', at: now + 5,
    }, now + 20)
    assert.equal(replay.role, 'viewer')
    assert.deepEqual(replay.sites, ['site-a'])
    assert.equal(replay.pendingRevocation, false)
    db.close()

    db = new DatabaseSync(file)
    const reopened = createAccessLedger({
      db,
      organizationId: 'org-1',
      members: shrunkMembers,
      sites: baseSites(),
      devices: baseDevices(),
      readActive: () => baseActive(),
    })
    assert.equal(db.prepare(`
      SELECT COUNT(*) AS count FROM access_ledger_authority_loss
      WHERE organization_id = ? AND member_id = ?
    `).get('org-1', 'viewer1').count, 1)
    assert.equal(reopened.resolve(VIEWER, now + 30).pendingRevocation, false)
    assert.equal(reopened.resolve(VIEWER, now + 30).sites[0], 'site-a')
  } finally {
    try { db.close() } catch {}
    rmSync(dir, { recursive: true, force: true })
  }
})

test('legacy site-shrink dedup requires matching permissions and verified classification', () => {
  const members = [
    ...baseMembers(),
    { id: 'sup1', label: 'Support One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'sup-sub' },
    { id: 'aud1', label: 'Audit One', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'aud-sub' },
  ]
  const fixture = setup({ members })
  const { db } = fixture
  const now = 1_717_171_717_185
  const insertAssignment = (id, role, sites, grants) => db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', id, role, JSON.stringify(sites), JSON.stringify([]), JSON.stringify(grants),
    role === 'delegate' ? now + 50_000 : null, 1, 'idp', `${id === 'sup1' ? 'sup' : 'aud'}-sub`, 0,
  )
  const insertLegacyLoss = (id, lost, classification = null) => {
    const write = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at, legacy_classification)
      VALUES (?, ?, ?, ?, ?, ?, ?)
    `).run('org-1', id, 1, 'assignment-change', JSON.stringify(lost), now, classification)
    return Number(write.lastInsertRowid)
  }
  const acknowledge = (id, receiptId, lossId) => db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', receiptId, id, 1, now, lossId)

  insertAssignment('sup1', 'delegate', ['site-a', 'site-b'], ['support'])
  const supLoss = insertLegacyLoss('sup1', { sites: ['site-b'], grants: [], devices: [] })
  acknowledge('sup1', 'r-sup-legacy', supLoss)

  insertAssignment('aud1', 'viewer', ['site-a', 'site-b'], [])
  const audLoss = insertLegacyLoss(
    'aud1',
    { sites: ['site-b'], grants: [], devices: [] },
    JSON.stringify({ readSites: ['site-b'], supportSites: [], removedSites: ['site-b'] }),
  )
  acknowledge('aud1', 'r-aud-legacy', audLoss)

  const shrunk = fixture.makeLedger({
    members: members.map(member => (
      member.id === 'sup1' || member.id === 'aud1' ? { ...member, sites: ['site-a'] } : member
    )),
  })

  const supLosses = db.prepare(`
    SELECT lost_json FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
    ORDER BY id
  `).all('org-1', 'sup1')
  assert.equal(supLosses.length, 2)
  assert.deepEqual(JSON.parse(supLosses[1].lost_json), {
    sites: ['site-b'],
    grants: [],
    devices: [],
    readSites: [],
    supportSites: ['site-b'],
  })
  const supState = shrunk.resolve({ id: 'sup1', issuer: 'idp', subject: 'sup-sub' }, now + 1)
  assert.deepEqual(supState.sites, ['site-a'])
  assert.deepEqual(supState.grants, ['support'])
  assert.equal(supState.pendingRevocation, true)

  const audLosses = db.prepare(`
    SELECT lost_json, legacy_classification FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
    ORDER BY id
  `).all('org-1', 'aud1')
  assert.equal(audLosses.length, 1)
  assert.deepEqual(JSON.parse(audLosses[0].legacy_classification), {
    readSites: ['site-b'],
    supportSites: [],
    removedSites: ['site-b'],
  })
  const audState = shrunk.resolve({ id: 'aud1', issuer: 'idp', subject: 'aud-sub' }, now + 1)
  assert.deepEqual(audState.sites, ['site-a'])
  assert.equal(audState.pendingRevocation, false)
})

test('acknowledged legacy two-site removal survives partial config restore without duplicate loss', () => {
  const fixture = setup()
  const { db } = fixture
  const now = 1_717_171_717_186
  db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'viewer1', 'viewer', JSON.stringify(['site-a', 'site-b', 'site-c']),
    JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'viewer-sub', 0,
  )
  const legacyLost = JSON.stringify({ sites: ['site-b', 'site-c'], grants: [], devices: [] })
  const write = db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'assignment-change', legacyLost, now)
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'r-legacy-two', 'viewer1', 1, now, Number(write.lastInsertRowid))

  const restarted = fixture.makeLedger()
  const losses = db.prepare(`
    SELECT lost_json FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).all('org-1', 'viewer1')
  assert.equal(losses.length, 1)
  assert.equal(losses[0].lost_json, legacyLost)
  const assignment = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.deepEqual(JSON.parse(assignment.sites_json), ['site-a'])
  assert.equal(assignment.pending_revocation, 0)
  const state = restarted.resolve(VIEWER, now + 10)
  assert.deepEqual(state.sites, ['site-a'])
  assert.equal(state.pendingRevocation, false)
  const replay = restarted.confirmRevocation({
    id: 'viewer1', version: 1, receiptId: 'r-legacy-two', at: now,
  }, now + 20)
  assert.deepEqual(replay.sites, ['site-a'])
  assert.equal(replay.pendingRevocation, false)

  const reopened = fixture.makeLedger()
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1').count, 1)
  assert.deepEqual(reopened.resolve(VIEWER, now + 30).sites, ['site-a'])
  assert.equal(reopened.resolve(VIEWER, now + 30).pendingRevocation, false)
})

test('pinless employee keeps acknowledged legacy config site removal after config restore', () => {
  const fixture = setup()
  const { db } = fixture
  const now = 1_717_171_717_187
  db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'emp1', 'employee', JSON.stringify(['site-a', 'site-b']),
    JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'emp-sub', 0,
  )
  const legacyLost = JSON.stringify({ sites: ['site-b'], grants: [], devices: [] })
  const write = db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'emp1', 1, 'assignment-change', legacyLost, now)
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'r-emp-legacy', 'emp1', 1, now, Number(write.lastInsertRowid))

  const restarted = fixture.makeLedger()
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1').count, 1)
  const assignment = db.prepare(`
    SELECT sites_json, devices_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(assignment.sites_json), ['site-a'])
  assert.deepEqual(JSON.parse(assignment.devices_json), [])
  assert.equal(assignment.pending_revocation, 0)
  const state = restarted.resolve(EMPLOYEE, now + 10)
  assert.equal(state.role, 'employee')
  assert.deepEqual(state.sites, ['site-a'])
  assert.equal(state.pendingRevocation, false)
  const replay = restarted.confirmRevocation({
    id: 'emp1', version: 1, receiptId: 'r-emp-legacy', at: now,
  }, now + 20)
  assert.deepEqual(replay.sites, ['site-a'])
  assert.equal(replay.pendingRevocation, false)
  const reopened = fixture.makeLedger()
  assert.equal(reopened.authorityLossHistory('emp1').length, 1)
  assert.deepEqual(reopened.resolve(EMPLOYEE, now + 30).sites, ['site-a'])
})

test('employee role transition audit preserves legitimately retained sites across restart', () => {
  const fixture = setup()
  const { db } = fixture
  const now = 1_717_171_717_188
  db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'emp1', 'employee', JSON.stringify(['site-a', 'site-b']),
    JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'emp-sub', 0,
  )
  const write = db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'emp1', 1, 'assignment-change', JSON.stringify({
    sites: ['site-a', 'site-b'], grants: [], devices: [],
  }), now)
  db.prepare(`
    INSERT INTO access_ledger_audit
      (organization_id, actor_id, actor_issuer, actor_subject, action,
       target_id, version, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'admin1', 'idp', 'admin-sub', 'access.set', 'emp1', 1,
    JSON.stringify({
      before: {
        role: 'viewer', sites: ['site-a', 'site-b'], devices: [], grants: [],
        until: null, version: 0, pendingRevocation: false,
      },
      requested: {
        role: 'employee', sites: ['site-a', 'site-b'], devices: [], grants: [], until: null,
      },
      after: {
        role: 'employee', sites: ['site-a', 'site-b'], devices: [], grants: [],
        until: null, version: 1, pendingRevocation: false,
      },
    }),
    now,
  )
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'r-emp-role', 'emp1', 1, now, Number(write.lastInsertRowid))

  const restarted = fixture.makeLedger()
  assert.equal(db.prepare(`
    SELECT COUNT(*) AS count FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1').count, 1)
  const assignment = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'emp1')
  assert.deepEqual(JSON.parse(assignment.sites_json), ['site-a', 'site-b'])
  assert.equal(assignment.pending_revocation, 0)
  const state = restarted.resolve(EMPLOYEE, now + 10)
  assert.equal(state.role, 'employee')
  assert.deepEqual(state.sites, ['site-a', 'site-b'])
  assert.equal(state.pendingRevocation, false)
  const reopened = fixture.makeLedger()
  assert.equal(reopened.authorityLossHistory('emp1').length, 1)
  assert.deepEqual(reopened.resolve(EMPLOYEE, now + 20).sites, ['site-a', 'site-b'])
})

test('further configured shrink after acknowledged legacy loss records only the new delta', () => {
  const members = baseMembers().map(member => (
    member.id === 'viewer1' ? { ...member, sites: ['site-a'] } : member
  ))
  const fixture = setup({ members })
  const { db } = fixture
  const now = Date.now() + 100_000
  db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'viewer1', 'viewer', JSON.stringify(['site-a', 'site-b', 'site-c']),
    JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'viewer-sub', 0,
  )
  const legacyLost = JSON.stringify({ sites: ['site-b'], grants: [], devices: [] })
  const write = db.prepare(`
    INSERT INTO access_ledger_authority_loss
      (organization_id, member_id, version, cause, lost_json, at)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'viewer1', 1, 'assignment-change', legacyLost, now)
  db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', 'r-legacy-one', 'viewer1', 1, now, Number(write.lastInsertRowid))

  const sweepStart = Date.now()
  const shrunk = fixture.makeLedger()
  const sweepEnd = Date.now()
  const losses = db.prepare(`
    SELECT id, lost_json, at FROM access_ledger_authority_loss
    WHERE organization_id = ? AND member_id = ?
    ORDER BY id
  `).all('org-1', 'viewer1')
  assert.equal(losses.length, 2)
  assert.equal(losses[0].lost_json, legacyLost)
  assert.deepEqual(JSON.parse(losses[1].lost_json), {
    sites: ['site-c'],
    grants: [],
    devices: [],
    readSites: ['site-c'],
    supportSites: [],
  })
  assert.ok(losses[1].at >= sweepStart && losses[1].at <= sweepEnd)
  const assignment = db.prepare(`
    SELECT sites_json, pending_revocation
    FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'viewer1')
  assert.deepEqual(JSON.parse(assignment.sites_json), ['site-a'])
  assert.equal(assignment.pending_revocation, 1)
  const state = shrunk.resolve(VIEWER, now + 10)
  assert.deepEqual(state.sites, ['site-a'])
  assert.equal(state.pendingRevocation, true)
  assert.throws(
    () => shrunk.confirmRevocation({
      id: 'viewer1', version: 1, receiptId: 'r-legacy-one', at: now,
    }, now + 20),
    isError(409, 'access-receipt-stale'),
  )
  const confirmed = shrunk.confirmRevocation({
    id: 'viewer1', version: 1, receiptId: 'r-new-delta', at: now,
  }, now + 30)
  assert.equal(confirmed.pendingRevocation, false)
  assert.deepEqual(confirmed.sites, ['site-a'])
  assert.equal(shrunk.authorityLossHistory('viewer1').length, 2)
})

test('legacy audit-only delegate quarantines acknowledged lost sites and retains authenticated transitions', () => {
  const members = [
    ...baseMembers(),
    { id: 'aud1', label: 'Audit One', role: 'viewer', sites: ['site-a', 'site-b', 'site-c'], issuer: 'idp', subject: 'aud1-sub' },
    { id: 'aud2', label: 'Audit Two', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'aud2-sub' },
    { id: 'aud3', label: 'Audit Three', role: 'viewer', sites: ['site-a', 'site-b'], issuer: 'idp', subject: 'aud3-sub' },
  ]
  const fixture = setup({ members })
  const { db } = fixture
  const now = Date.now() + 100_000
  const insertAssignment = (id, subject, sites) => db.prepare(`
    INSERT INTO access_ledger_assignments
      (organization_id, member_id, role, sites_json, devices_json, grants_json,
       until, version, issuer, subject, pending_revocation)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', id, 'delegate', JSON.stringify(sites), JSON.stringify([]),
    JSON.stringify(['audit']), now + 50_000, 1, 'idp', subject, 0,
  )
  const insertLoss = (id, sites) => {
    const write = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', id, 1, 'assignment-change', JSON.stringify({
      sites, grants: [], devices: [],
    }), now)
    return Number(write.lastInsertRowid)
  }
  const insertReceipt = (id, receiptId, cutoff) => db.prepare(`
    INSERT INTO access_ledger_revocation_receipts
      (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run('org-1', receiptId, id, 1, now, cutoff)
  const insertTransitionAudit = (id, grants) => db.prepare(`
    INSERT INTO access_ledger_audit
      (organization_id, actor_id, actor_issuer, actor_subject, action,
       target_id, version, detail, at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1', 'admin1', 'idp', 'admin-sub', 'access.set', id, 1,
    JSON.stringify({
      before: {
        role: 'viewer', sites: ['site-a', 'site-b'], devices: [], grants: [],
        until: null, version: 0, pendingRevocation: false,
      },
      requested: {
        role: 'delegate', sites: ['site-a', 'site-b'], devices: [], grants, until: now + 50_000,
      },
      after: {
        role: 'delegate', sites: ['site-a', 'site-b'], devices: [], grants,
        until: now + 50_000, version: 1, pendingRevocation: false,
      },
    }),
    now,
  )

  insertAssignment('aud1', 'aud1-sub', ['site-a', 'site-b', 'site-c'])
  insertReceipt('aud1', 'r-aud1', insertLoss('aud1', ['site-b', 'site-c']))
  insertAssignment('aud2', 'aud2-sub', ['site-a', 'site-b'])
  insertTransitionAudit('aud2', ['audit'])
  insertReceipt('aud2', 'r-aud2', insertLoss('aud2', ['site-a', 'site-b']))
  insertAssignment('aud3', 'aud3-sub', ['site-a', 'site-b'])
  insertTransitionAudit('aud3', ['reports'])
  insertReceipt('aud3', 'r-aud3', insertLoss('aud3', ['site-a', 'site-b']))

  const restarted = fixture.makeLedger()
  const aud1Row = db.prepare(`
    SELECT sites_json, pending_revocation FROM access_ledger_assignments
    WHERE organization_id = ? AND member_id = ?
  `).get('org-1', 'aud1')
  assert.deepEqual(JSON.parse(aud1Row.sites_json), ['site-a'])
  assert.equal(aud1Row.pending_revocation, 0)
  const aud1State = restarted.resolve({ id: 'aud1', issuer: 'idp', subject: 'aud1-sub' }, now + 1)
  assert.equal(aud1State.role, 'delegate')
  assert.deepEqual(aud1State.sites, ['site-a'])
  assert.deepEqual(aud1State.grants, ['audit'])
  assert.equal(aud1State.pendingRevocation, false)
  assert.equal(restarted.authorityLossHistory('aud1').length, 1)

  const aud2State = restarted.resolve({ id: 'aud2', issuer: 'idp', subject: 'aud2-sub' }, now + 1)
  assert.deepEqual(aud2State.sites, ['site-a', 'site-b'])
  assert.deepEqual(aud2State.grants, ['audit'])
  assert.equal(aud2State.pendingRevocation, false)
  assert.equal(restarted.authorityLossHistory('aud2').length, 1)

  const aud3State = restarted.resolve({ id: 'aud3', issuer: 'idp', subject: 'aud3-sub' }, now + 1)
  assert.deepEqual(aud3State.sites, [])
  assert.deepEqual(aud3State.grants, ['audit'])
  assert.equal(aud3State.pendingRevocation, false)
  assert.equal(restarted.authorityLossHistory('aud3').length, 1)

  const partial = fixture.makeLedger({
    members: members.map(member => (
      member.id === 'aud1' ? { ...member, sites: ['site-a', 'site-b'] } : member
    )),
  })
  assert.deepEqual(
    partial.resolve({ id: 'aud1', issuer: 'idp', subject: 'aud1-sub' }, now + 2).sites,
    ['site-a'],
  )
  assert.equal(partial.authorityLossHistory('aud1').length, 1)
  const reopened = fixture.makeLedger()
  assert.deepEqual(
    reopened.resolve({ id: 'aud1', issuer: 'idp', subject: 'aud1-sub' }, now + 3).sites,
    ['site-a'],
  )
  assert.equal(reopened.authorityLossHistory('aud1').length, 1)
})

test('acknowledged role-transition site loss does not suppress later real configured shrink', () => {
  for (const format of ['legacy', 'explicit']) {
    const members = baseMembers()
    const fixture = setup({ members })
    const { db } = fixture
    const emp = { id: 'emp1', issuer: 'idp', subject: 'emp-sub' }
    const now = Date.now() + 100_000
    db.prepare(`
      INSERT INTO access_ledger_assignments
        (organization_id, member_id, role, sites_json, devices_json, grants_json,
         until, version, issuer, subject, pending_revocation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'emp1', 'employee', JSON.stringify(['site-a', 'site-b']),
      JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'emp-sub', 0,
    )
    const lostJson = format === 'legacy'
      ? JSON.stringify({ sites: ['site-a', 'site-b'], grants: [], devices: [] })
      : JSON.stringify({
        sites: ['site-a', 'site-b'],
        readSites: ['site-a', 'site-b'],
        supportSites: [],
        grants: [],
        devices: [],
      })
    const write = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'emp1', 1, 'assignment-change', lostJson, now)
    db.prepare(`
      INSERT INTO access_ledger_audit
        (organization_id, actor_id, actor_issuer, actor_subject, action,
         target_id, version, detail, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'admin1', 'idp', 'admin-sub', 'access.set', 'emp1', 1,
      JSON.stringify({
        before: {
          role: 'viewer', sites: ['site-a', 'site-b'], devices: [], grants: [],
          until: null, version: 0, pendingRevocation: false,
        },
        requested: {
          role: 'employee', sites: ['site-a', 'site-b'], devices: [], grants: [], until: null,
        },
        after: {
          role: 'employee', sites: ['site-a', 'site-b'], devices: [], grants: [],
          until: null, version: 1, pendingRevocation: false,
        },
      }),
      now,
    )
    db.prepare(`
      INSERT INTO access_ledger_revocation_receipts
        (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'r-role', 'emp1', 1, now, Number(write.lastInsertRowid))

    const shrunkMembers = members.map(member => (
      member.id === 'emp1' ? { ...member, sites: [] } : member
    ))
    const shrunk = fixture.makeLedger({ members: shrunkMembers })
    const state = shrunk.resolve(emp, now + 1)
    assert.equal(state.role, 'employee')
    assert.deepEqual(state.sites, [])
    assert.equal(state.pendingRevocation, true)
    const losses = shrunk.authorityLossHistory('emp1')
    assert.equal(losses.length, 2)
    assert.deepEqual(losses[0], {
      memberId: 'emp1',
      version: 1,
      cause: 'assignment-change',
      lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
      at: now,
    })
    assert.equal(losses[1].memberId, 'emp1')
    assert.equal(losses[1].version, 1)
    assert.notEqual(losses[1].cause, 'assignment-change')
    assert.deepEqual(losses[1].lostRights, {
      sites: ['site-a', 'site-b'],
      grants: [],
      devices: [],
    })
    const events = memberEntry(
      shrunk.execute(ADMIN, 'access.list', {}, now + 1), 'emp1',
    ).revocationEvents
    assert.equal(events.length, 2)
    for (const event of events) {
      assert.equal(event.version, 1)
      assert.equal(event.cause, 'assignment-change')
      assert.equal(event.siteCount, 2)
      assert.equal(event.deviceCount, 0)
      assert.equal(event.grantCount, 0)
    }
    assert.throws(
      () => shrunk.confirmRevocation({
        id: 'emp1', version: 1, receiptId: 'r-role', at: now,
      }, now + 2),
      isError(409, 'access-receipt-stale'),
    )
    const confirmed = shrunk.confirmRevocation({
      id: 'emp1', version: 1, receiptId: 'r-shrink', at: now + 1,
    }, now + 3)
    assert.equal(confirmed.pendingRevocation, false)
    assert.deepEqual(confirmed.sites, [])

    const partial = fixture.makeLedger({
      members: members.map(member => (
        member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
      )),
    })
    const partialState = partial.resolve(emp, now + 4)
    assert.deepEqual(partialState.sites, [])
    assert.equal(partialState.pendingRevocation, false)
    assert.equal(partial.authorityLossHistory('emp1').length, 2)
    const restored = fixture.makeLedger({ members })
    const restoredState = restored.resolve(emp, now + 5)
    assert.deepEqual(restoredState.sites, [])
    assert.equal(restoredState.pendingRevocation, false)
    assert.equal(restored.authorityLossHistory('emp1').length, 2)
  }
})

test('partial configured shrink after role transition retaining extra sites requires new proof', () => {
  for (const format of ['legacy', 'explicit']) {
    const members = baseMembers()
    const fixture = setup({ members })
    const { db } = fixture
    const emp = { id: 'emp1', issuer: 'idp', subject: 'emp-sub' }
    const now = Date.now() + 100_000
    db.prepare(`
      INSERT INTO access_ledger_assignments
        (organization_id, member_id, role, sites_json, devices_json, grants_json,
         until, version, issuer, subject, pending_revocation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'emp1', 'employee', JSON.stringify(['site-a', 'site-b']),
      JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'emp-sub', 0,
    )
    const lostJson = format === 'legacy'
      ? JSON.stringify({ sites: ['site-a'], grants: [], devices: [] })
      : JSON.stringify({
        sites: ['site-a'],
        readSites: ['site-a'],
        supportSites: [],
        grants: [],
        devices: [],
      })
    const write = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'emp1', 1, 'assignment-change', lostJson, now)
    db.prepare(`
      INSERT INTO access_ledger_audit
        (organization_id, actor_id, actor_issuer, actor_subject, action,
         target_id, version, detail, at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'admin1', 'idp', 'admin-sub', 'access.set', 'emp1', 1,
      JSON.stringify({
        before: {
          role: 'viewer', sites: ['site-a'], devices: [], grants: [],
          until: null, version: 0, pendingRevocation: false,
        },
        requested: {
          role: 'employee', sites: ['site-a', 'site-b'], devices: [], grants: [], until: null,
        },
        after: {
          role: 'employee', sites: ['site-a', 'site-b'], devices: [], grants: [],
          until: null, version: 1, pendingRevocation: false,
        },
      }),
      now,
    )
    db.prepare(`
      INSERT INTO access_ledger_revocation_receipts
        (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'r-partial-role', 'emp1', 1, now, Number(write.lastInsertRowid))

    const shrunkMembers = members.map(member => (
      member.id === 'emp1' ? { ...member, sites: ['site-b'] } : member
    ))
    const shrunk = fixture.makeLedger({ members: shrunkMembers })
    const state = shrunk.resolve(emp, now + 1)
    assert.equal(state.role, 'employee')
    assert.deepEqual(state.sites, ['site-b'])
    assert.equal(state.pendingRevocation, true)
    const losses = shrunk.authorityLossHistory('emp1')
    assert.equal(losses.length, 2)
    assert.deepEqual(losses[0], {
      memberId: 'emp1',
      version: 1,
      cause: 'assignment-change',
      lostRights: { sites: ['site-a'], grants: [], devices: [] },
      at: now,
    })
    assert.equal(losses[1].memberId, 'emp1')
    assert.equal(losses[1].version, 1)
    assert.notEqual(losses[1].cause, 'assignment-change')
    assert.deepEqual(losses[1].lostRights, {
      sites: ['site-a'],
      grants: [],
      devices: [],
    })
    const events = memberEntry(
      shrunk.execute(ADMIN, 'access.list', {}, now + 1), 'emp1',
    ).revocationEvents
    assert.equal(events.length, 2)
    for (const event of events) {
      assert.equal(event.version, 1)
      assert.equal(event.cause, 'assignment-change')
      assert.equal(event.siteCount, 1)
      assert.equal(event.deviceCount, 0)
      assert.equal(event.grantCount, 0)
    }
  }
})

test('explicit legacy config loss without role-transition evidence is not duplicated', () => {
  const members = baseMembers().map(member => (
    member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
  ))
  for (const format of ['legacy', 'explicit']) {
    const fixture = setup({ members })
    const { db } = fixture
    const now = Date.now() + 100_000
    db.prepare(`
      INSERT INTO access_ledger_assignments
        (organization_id, member_id, role, sites_json, devices_json, grants_json,
         until, version, issuer, subject, pending_revocation)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'emp1', 'employee', JSON.stringify(['site-a', 'site-b']),
      JSON.stringify([]), JSON.stringify([]), null, 1, 'idp', 'emp-sub', 0,
    )
    const lostJson = format === 'legacy'
      ? JSON.stringify({ sites: ['site-b'], grants: [], devices: [] })
      : JSON.stringify({
        sites: ['site-b'],
        readSites: ['site-b'],
        supportSites: [],
        grants: [],
        devices: [],
      })
    const write = db.prepare(`
      INSERT INTO access_ledger_authority_loss
        (organization_id, member_id, version, cause, lost_json, at)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'emp1', 1, 'assignment-change', lostJson, now)
    db.prepare(`
      INSERT INTO access_ledger_revocation_receipts
        (organization_id, receipt_id, member_id, version, confirmed_at, loss_cutoff)
      VALUES (?, ?, ?, ?, ?, ?)
    `).run('org-1', 'r-config', 'emp1', 1, now, Number(write.lastInsertRowid))
    const restarted = fixture.makeLedger()
    assert.equal(restarted.authorityLossHistory('emp1').length, 1)
    const state = restarted.resolve(EMPLOYEE, now + 1)
    assert.deepEqual(state.sites, ['site-a'])
    assert.equal(state.pendingRevocation, false)
  }
})
