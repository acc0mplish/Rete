import test from 'node:test'
import assert from 'node:assert/strict'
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
  assert.deepEqual(memberEntry(disabled, 'viewer1'), {
    ...memberEntry(listed, 'viewer1'),
    role: 'disabled',
    sites: [],
    devices: [],
    version: 2,
    pendingRevocation: true,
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
  assert.equal(memberEntry(granted, 'viewer1').pendingRevocation, true)
  assert.equal(ledger.resolve(VIEWER, now + 59_999).role, 'delegate')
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
    cause: 'assignment-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  }, {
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
  const changed = fixture.makeLedger({ members: replaced })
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
  assert.deepEqual(identityLoss, [{
    memberId: 'viewer1',
    version: 1,
    cause: 'identity-change',
    lostRights: { sites: ['site-a', 'site-b'], grants: [], devices: [] },
    at: now,
  }])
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
  assert.equal(ledger.resolve(REP, now).pendingRevocation, true)
  assert.deepEqual(ledger.authorityLossHistory('viewerRep'), [{
    memberId: 'viewerRep',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-a'], grants: [], devices: [] },
    at: now,
  }])
  assert.equal(ledger.resolve(REP, now + 1).pendingRevocation, true)
  assert.equal(ledger.authorityLossHistory('viewerRep').length, 1)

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
  const now = 20_000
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

  const reduced = fixture.makeLedger({
    members: baseMembers().map(member => (
      member.id === 'emp1' ? { ...member, sites: ['site-a'] } : member
    )),
  })
  const narrowed = reduced.resolve(EMPLOYEE, now + 1)
  assert.deepEqual(narrowed.sites, ['site-a'])
  assert.deepEqual(narrowed.devices, ['dev-a1'])
  assert.equal(narrowed.pendingRevocation, true)
  assert.deepEqual(reduced.authorityLossHistory('emp1').slice(1), [{
    memberId: 'emp1',
    version: 1,
    cause: 'assignment-change',
    lostRights: { sites: ['site-b'], grants: [], devices: ['dev-b1'] },
    at: now + 1,
  }])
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
  assert.deepEqual(changedPin.devices, ['dev-b1'])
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
  const replaced = fixture.makeLedger({ members: replacedMembers })
  const NEW_ID1 = { id: 'id1', issuer: 'idp', subject: 'id1-sub-new' }
  const atReplacement = now + 5000
  const invalidated = replaced.resolve(NEW_ID1, atReplacement)
  assert.equal(invalidated.role, 'disabled')
  assert.equal(invalidated.version, 1)
  assert.equal(invalidated.pendingRevocation, true)
  assert.deepEqual(replaced.authorityLossHistory('id1'), [{
    memberId: 'id1',
    version: 1,
    cause: 'identity-change',
    lostRights: { sites: ['site-a'], grants: [], devices: [] },
    at: atReplacement,
  }])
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
