import assert from 'node:assert/strict'
import test from 'node:test'
import { eligiblePermissions, guardWithdrawal } from './guard.mjs'

const organizationId = 'synthetic-org'
const now = 1_800_000_000_000
const grants = ['member.read', 'role.manage', 'device.read', 'session.run', 'export',
  'member.assign', 'member.edit', 'policy.release', 'request.approve']

function admin(overrides = {}) {
  return {
    organizationId, id: 'admin-1', issuer: 'https://issuer.example', subject: 'admin-subject',
    label: 'Admin', role: 'admin', source: 'oidc', enabled: true,
    permissions: grants, sites: ['site-1', 'site-2'], groups: ['group-1', 'group-2'],
    revision: 'admin-revision', syncedAt: now, ...overrides,
  }
}

function viewer(overrides = {}) {
  return {
    organizationId, id: 'viewer-1', issuer: 'https://issuer.example', subject: 'viewer-subject',
    label: 'Viewer', role: 'viewer', source: 'oidc', enabled: true,
    permissions: ['device.read', 'session.run'], sites: ['site-1'], groups: ['group-1'],
    revision: 'viewer-revision', syncedAt: now, ...overrides,
  }
}

function input(overrides = {}) {
  const actor = overrides.actor === undefined ? admin() : overrides.actor
  const target = overrides.target === undefined ? viewer() : overrides.target
  const login = overrides.login === undefined ? {
    organizationId, issuer: actor.issuer, subject: actor.subject,
    sessionRevision: 'session-revision-1', mfa: true,
  } : overrides.login
  return { organizationId, actor, target, login, now, permission: 'device.read', ...overrides }
}

function denied(value) {
  assert.throws(() => guardWithdrawal(value), error =>
    error?.status === 403 && error?.code === 'organization-role-denied')
}

test('eligible permissions are the frozen withdrawal deny list only', () => {
  assert.ok(Object.isFrozen(eligiblePermissions))
  assert.deepEqual(eligiblePermissions, [
    'device.read', 'session.run', 'export', 'member.assign',
    'member.edit', 'policy.release', 'request.approve',
  ])
  assert.equal(eligiblePermissions.includes('role.manage'), false)
  assert.equal(eligiblePermissions.includes('member.read'), false)
})

test('inspect and eligible withdrawal succeed only for fresh current scope', () => {
  assert.equal(guardWithdrawal(input({ permission: undefined })), true)
  assert.equal(guardWithdrawal(input()), true)
  assert.equal(guardWithdrawal(input({ now: now + 300_000 })), true)
  assert.equal(guardWithdrawal(input({ actor: admin({ syncedAt: now - 300_000 }) })), true)
})

test('group and site scope must be a nonempty subset of actor', () => {
  denied(input({ actor: admin({ groups: ['group-1'] }), target: viewer({ groups: ['group-2'] }) }))
  denied(input({ actor: admin({ sites: ['site-1'] }), target: viewer({ sites: ['site-2'] }) }))
  denied(input({ target: viewer({ groups: [] }) }))
  denied(input({ target: viewer({ sites: [] }) }))
})

test('signed login must match actor issuer, subject, org, and session', () => {
  const base = input()
  denied({ ...base, login: { ...base.login, issuer: undefined } })
  denied({ ...base, login: { ...base.login, issuer: 'https://other.example' } })
  denied({ ...base, login: { ...base.login, subject: 'other-subject' } })
  denied({ ...base, login: { ...base.login, organizationId: 'other-org' } })
  denied({ ...base, login: { ...base.login, organizationId: undefined } })
  denied({ ...base, login: { ...base.login, sessionRevision: '' } })
})

test('actor and target must both be fresh within 300000ms', () => {
  denied(input({ actor: admin({ syncedAt: now - 300_001 }) }))
  denied(input({ target: viewer({ syncedAt: now - 300_001 }) }))
  denied(input({
    now: now + 1,
    actor: admin({ syncedAt: now - 300_000 }),
    target: viewer({ syncedAt: now }),
  }))
})

test('admin requires MFA from signed login', () => {
  const base = input()
  denied({ ...base, login: { ...base.login, mfa: false } })
  denied({ ...base, login: { ...base.login, mfa: 'true' } })
  denied({ ...base, login: { ...base.login, mfa: undefined } })
  denied(input({ actor: admin({ mfa: false }) }))
})

test('self and administrator targets are denied', () => {
  denied(input({ target: viewer({ id: 'admin-1' }) }))
  denied(input({ target: viewer({ subject: 'admin-subject' }) }))
  denied(input({ target: viewer({ role: 'admin' }) }))
  denied(input({ actor: admin({ role: 'viewer' }) }))
})

test('disabled principals are denied', () => {
  denied(input({ actor: admin({ enabled: false }) }))
  denied(input({ target: viewer({ enabled: false }) }))
})

test('cross-organization principals and non-OIDC actors are denied', () => {
  denied(input({ actor: admin({ organizationId: 'other-org' }) }))
  denied(input({ target: viewer({ organizationId: 'other-org' }) }))
  denied(input({ organizationId: 'other-org' }))
  denied(input({ actor: admin({ source: 'local' }) }))
})

test('invalid clock and future sync times are denied', () => {
  for (const invalid of [0, -1, 1.5, Number.MAX_SAFE_INTEGER + 1, NaN]) {
    denied(input({ now: invalid }))
  }
  denied(input({ actor: admin({ syncedAt: now + 1 }) }))
  denied(input({ target: viewer({ syncedAt: now + 1 }) }))
})

test('withdrawal permission must be eligible and present on both sides', () => {
  denied(input({ permission: 'role.manage' }))
  denied(input({ permission: 'member.read' }))
  denied(input({ permission: 'policy.release' }))
  denied(input({ permission: 'device.read', actor: admin({ permissions: grants.filter(p => p !== 'device.read') }) }))
  denied(input({ permission: null }))
  assert.equal(guardWithdrawal(input({ permission: undefined })), true)
  assert.equal(guardWithdrawal(input({ permission: 'session.run' })), true)
  for (const permission of eligiblePermissions) {
    const target = viewer({ permissions: [...eligiblePermissions] })
    assert.equal(guardWithdrawal(input({ permission, target })), true)
  }
})
