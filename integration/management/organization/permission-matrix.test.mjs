import { test } from 'node:test'
import assert from 'node:assert/strict'
import { can } from './access.mjs'

// One synthetic organization with explicit lists and UTC integer milliseconds.
const organizationId = 'org-alpha'
const now = 1_800_000_000_000
const maxAge = 300_000
const freshAt = now - 1_000
const permissions = Object.freeze([
  'member.read', 'member.assign', 'member.edit', 'device.read', 'session.run',
  'policy.release', 'request.approve', 'export', 'role.manage', 'report.manage',
])
const readOnly = new Set(['member.read', 'device.read'])
const siteId = 'site-a'
const groupId = 'group-a'

function deepFreeze(value) {
  if (value !== null && typeof value === 'object') {
    for (const key of Reflect.ownKeys(value)) deepFreeze(value[key])
    Object.freeze(value)
  }
  return value
}

function actor(overrides = {}) {
  return deepFreeze({
    organizationId,
    id: 'user-1',
    issuer: 'https://idp.example.test',
    subject: 'subject-1',
    label: 'Synthetic Operator',
    role: 'admin',
    source: 'oidc',
    enabled: true,
    permissions: [...permissions],
    sites: [siteId],
    groups: [groupId],
    revision: 'rev-1',
    syncedAt: freshAt,
    mfa: true,
    ...overrides,
  })
}

function scope(action, overrides = {}) {
  return deepFreeze({ organizationId, action, siteId, groupId, ...overrides })
}

test('all ten permissions are granted with explicit permission, correct scope and fresh admin MFA', () => {
  assert.equal(permissions.length, 10)
  assert.equal(new Set(permissions).size, 10)
  for (const action of permissions) {
    const frozenActor = actor()
    const frozenScope = scope(action)
    assert.equal(can(frozenActor, frozenScope, now), true, action)
    assert.equal(can(frozenActor, frozenScope, now), true, `deterministic ${action}`)
  }
})

test('explicit permission matrix has no implicit grant or aggregate role', () => {
  for (const granted of permissions) {
    const holder = actor({ permissions: [granted] })
    for (const action of permissions) {
      assert.equal(can(holder, scope(action), now), granted === action, `${granted} -> ${action}`)
    }
  }
  const adminWithoutApproval = actor({
    permissions: permissions.filter(action => action !== 'request.approve'),
  })
  assert.equal(can(adminWithoutApproval, scope('request.approve'), now), false)
})

test('denies foreign organization, site and group for every permission', () => {
  for (const action of permissions) {
    const full = actor()
    assert.equal(can(full, scope(action, { organizationId: 'org-beta' }), now), false, action)
    assert.equal(can(full, scope(action, { siteId: 'site-b' }), now), false, action)
    assert.equal(can(full, scope(action, { groupId: 'group-b' }), now), false, action)
    assert.equal(can(full, scope(action, { siteId: 'site-b', groupId: 'group-b' }), now), false, action)
  }
})

test('requires both site and group scope entries even when identifiers are reused', () => {
  const variants = [
    actor({ sites: [siteId], groups: [] }),
    actor({ sites: [], groups: [groupId] }),
    actor({ sites: ['site-b'], groups: [groupId] }),
    actor({ sites: [siteId], groups: ['group-b'] }),
  ]
  for (const action of permissions) {
    for (const candidate of variants) {
      assert.equal(can(candidate, scope(action), now), false, action)
    }
    assert.equal(can(actor(), scope(action, { siteId: undefined }), now), false, action)
    assert.equal(can(actor(), scope(action, { groupId: undefined }), now), false, action)
  }
  const reused = scope('device.read', { siteId: 'node-1', groupId: 'node-1' })
  assert.equal(can(actor({ sites: ['node-1'], groups: [] }), reused, now), false)
  assert.equal(can(actor({ sites: [], groups: ['node-1'] }), reused, now), false)
  assert.equal(can(actor({ sites: ['node-1'], groups: ['node-1'] }), reused, now), true)
})

test('revocation takes effect immediately for permissions, enabled state and scope', () => {
  for (const action of permissions) {
    const revoked = actor({ permissions: permissions.filter(item => item !== action) })
    assert.equal(can(revoked, scope(action), now), false, `revoked ${action}`)
    assert.equal(can(actor({ enabled: false }), scope(action), now), false, `disabled ${action}`)
    assert.equal(can(actor({ sites: [] }), scope(action), now), false, `site ${action}`)
    assert.equal(can(actor({ groups: [] }), scope(action), now), false, `group ${action}`)
  }
  const retained = actor({ permissions: ['device.read'] })
  assert.equal(can(retained, scope('device.read'), now), true)
  assert.equal(can(retained, scope('export'), now), false)
})

test('enforces the five minute directory boundary exactly', () => {
  const exact = actor({ syncedAt: now - maxAge })
  const stale = actor({ syncedAt: now - maxAge - 1 })
  const atNow = actor({ syncedAt: now })
  for (const action of permissions) {
    assert.equal(can(exact, scope(action), now), true, `exact ${action}`)
    assert.equal(can(atNow, scope(action), now), true, `current ${action}`)
    assert.equal(can(stale, scope(action), now), readOnly.has(action), `stale ${action}`)
  }
  assert.equal(can(actor({ syncedAt: now + 1 }), scope('device.read'), now), false)
  assert.equal(can(actor({ syncedAt: 0 }), scope('device.read'), now), false)
  assert.equal(can(actor(), scope('device.read'), now + 0.5), false)
})

test('local fallback principals still require explicit permission, scope and admin MFA', () => {
  const staleLocal = actor({ source: 'local', syncedAt: now - maxAge - 1 })
  for (const action of permissions) {
    assert.equal(can(staleLocal, scope(action), now), readOnly.has(action), `local ${action}`)
  }
  assert.equal(can(actor({ source: 'local', permissions: [] }), scope('device.read'), now), false)
  assert.equal(can(actor({ source: 'local', sites: [] }), scope('device.read'), now), false)
  assert.equal(can(actor({ source: 'local', groups: [] }), scope('device.read'), now), false)
  assert.equal(can(actor({ source: 'local', mfa: false }), scope('device.read'), now), false)
})

test('admin actors require literal true MFA on every permission check', () => {
  for (const action of permissions) {
    assert.equal(can(actor({ mfa: false }), scope(action), now), false, `no mfa ${action}`)
    assert.equal(can(actor({ mfa: 'true' }), scope(action), now), false, `string mfa ${action}`)
    assert.equal(can(actor({ mfa: 1 }), scope(action), now), false, `numeric mfa ${action}`)
    assert.equal(can(actor({ mfa: true }), scope(action), now), true, `mfa ${action}`)
  }
  const viewer = actor({ role: 'viewer', mfa: false, permissions: ['export'] })
  assert.equal(can(viewer, scope('export'), now), true)
  assert.equal(can(actor({ role: 'viewer', mfa: undefined, permissions: ['export'] }), scope('export'), now), false)
})

test('grants come only from explicit lists, never wildcards or unknown actions', () => {
  const wildcardPermissions = actor({ permissions: ['*'] })
  const wildcardSites = actor({ sites: ['*'] })
  const wildcardGroups = actor({ groups: ['*'] })
  const empty = actor({ permissions: [] })
  for (const action of permissions) {
    assert.equal(can(wildcardPermissions, scope(action), now), false, `wildcard permission ${action}`)
    assert.equal(can(wildcardSites, scope(action), now), false, `wildcard site ${action}`)
    assert.equal(can(wildcardGroups, scope(action), now), false, `wildcard group ${action}`)
    assert.equal(can(empty, scope(action), now), false, `empty ${action}`)
  }
  assert.equal(can(actor(), scope('*'), now), false)
  assert.equal(can(actor(), scope('device.write'), now), false)
})

test('malformed inputs return boolean false without throwing or mutating fixtures', () => {
  const throwing = new Proxy({}, {
    get() { throw new Error('private-fixture-detail') },
  })
  assert.equal(can(null, scope('device.read'), now), false)
  assert.equal(can(actor(), null, now), false)
  assert.equal(can(actor(), scope('device.read'), null), false)
  assert.equal(can(throwing, scope('device.read'), now), false)
  assert.equal(can(actor(), { organizationId, action: 'device.read', siteId }, now), false)
  const frozenActor = actor()
  assert.equal(can(frozenActor, scope('device.read'), now), true)
  assert.deepEqual(frozenActor.permissions, [...permissions])
  assert.deepEqual(frozenActor.sites, [siteId])
  assert.deepEqual(frozenActor.groups, [groupId])
})
