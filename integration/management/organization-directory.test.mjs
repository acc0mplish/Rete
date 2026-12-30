import assert from 'node:assert/strict'
import test from 'node:test'
import { createOrganizationDirectory } from './organization/directory.mjs'

const start = 1_800_000_000_000
const organizationId = 'org-1'
const oidc = { issuer: 'oidc-fixture', subject: 'subject-1' }
const ldap = { issuer: 'ldap-fixture', subject: 'subject-1' }
const local = { issuer: 'oidc-fixture', subject: 'local-subject' }

function account(identity, overrides = {}) {
  return {
    ...identity, organizationId, id: 'member-1', label: 'Fixture member', role: 'viewer',
    source: 'oidc', enabled: true, permissions: ['member.read', 'device.read'],
    sites: ['site-1'], groups: ['group-1'], ...overrides,
  }
}

function fixture() {
  const accounts = [
    account(oidc),
    account(ldap, { id: 'member-2', source: 'ldap' }),
    account(local, { id: 'member-3', source: 'local' }),
    account({ ...oidc, subject: 'disabled' }, { id: 'member-4', enabled: false }),
  ]
  const ldapMapping = {
    subjectAttribute: 'uid', activeAttribute: 'enabled', rolesAttribute: 'roles',
    permissionsByRole: { reader: ['member.read', 'role.manage'], observer: ['device.read'] },
  }
  let now = start
  const options = { organizationId, accounts, ldapMapping, clock: () => now }
  const directory = createOrganizationDirectory(options)
  return {
    directory, options, advance: amount => { now += amount },
    syncOidc: (records, overrides = {}) =>
      directory.syncOidc({ organizationId, issuer: oidc.issuer, at: now, records, ...overrides }),
    syncLdap: entries =>
      directory.syncLdap({ organizationId, issuer: ldap.issuer, at: now, entries }),
  }
}

const activeOidc = { subject: oidc.subject, active: true }

test('directory starts with local fallback and isolates immutable snapshots', () => {
  const { directory, options, syncOidc } = fixture()
  assert.equal(directory.resolve(oidc), null)
  assert.equal(directory.resolve(ldap), null)
  const localPrincipal = directory.resolve(local)
  assert.equal(localPrincipal.syncedAt, start)
  assert.deepEqual(directory.list(), [localPrincipal])
  options.accounts[0].permissions.push('role.manage')
  options.accounts[0].sites.push('site-2')
  syncOidc([activeOidc, { subject: 'unknown', active: true }])
  const principal = directory.resolve({ ...oidc, role: 'admin' })
  assert.equal(principal.role, 'viewer')
  assert.equal(directory.resolve({ ...oidc, issuer: 'OIDC-fixture' }), null)
  assert.equal(directory.resolve({ ...oidc, subject: 'unknown' }), null)
  assert.deepEqual(principal.permissions, ['member.read', 'device.read'])
  assert.deepEqual(principal.sites, ['site-1'])
  for (const value of [principal, principal.permissions, principal.sites, principal.groups,
    directory.list()]) assert.ok(Object.isFrozen(value))
})

test('complete OIDC batches revoke omissions and explicit inactivity, and rotate on restore', () => {
  const { directory, syncOidc, advance } = fixture()
  syncOidc([activeOidc, { subject: 'disabled', active: true }])
  const first = directory.resolve(oidc)
  assert.equal(directory.resolve({ ...oidc, subject: 'disabled' }), null)
  assert.notEqual(first.revision, directory.resolve(local).revision)
  advance(1)
  syncOidc([activeOidc])
  assert.equal(directory.resolve(oidc).revision, first.revision)
  assert.equal(directory.resolve(oidc).syncedAt, start + 1)
  assert.equal(first.syncedAt, start)
  advance(1)
  syncOidc([{ ...activeOidc, active: false }])
  assert.equal(directory.resolve(oidc), null)
  advance(1)
  syncOidc([activeOidc])
  const restored = directory.resolve(oidc)
  assert.notEqual(restored.revision, first.revision)
  advance(1)
  syncOidc([])
  assert.equal(directory.resolve(oidc), null)
  advance(1)
  syncOidc([activeOidc])
  assert.notEqual(directory.resolve(oidc).revision, restored.revision)
  assert.deepEqual(directory.resolve(local).permissions, ['member.read', 'device.read'])
})

test('LDAP maps explicitly allowed grants within the configured ceiling', () => {
  const { directory, options, syncLdap, advance } = fixture()
  const entry = { uid: ldap.subject, enabled: true, roles: ['reader', 'admin'] }
  options.ldapMapping.permissionsByRole.reader.push('device.read')
  syncLdap([entry])
  const first = directory.resolve(ldap)
  assert.deepEqual(first.permissions, ['member.read'])
  assert.equal(first.role, 'viewer')
  assert.equal(directory.resolve(oidc), null)
  advance(1)
  syncLdap([{ ...entry, roles: ['observer', 'reader'] }])
  const expanded = directory.resolve(ldap)
  assert.deepEqual(expanded.permissions, ['member.read', 'device.read'])
  assert.notEqual(expanded.revision, first.revision)
  advance(1)
  syncLdap([{ ...entry, roles: ['reader', 'observer'] }])
  assert.equal(directory.resolve(ldap).revision, expanded.revision)
  advance(1)
  syncLdap([{ ...entry, roles: ['unmapped'] }])
  assert.deepEqual(directory.resolve(ldap).permissions, [])
  assert.notEqual(directory.resolve(ldap).revision, expanded.revision)
})

test('invalid batches preserve principals and the issuer watermark', () => {
  const { directory, syncOidc, advance } = fixture()
  syncOidc([activeOidc])
  const first = directory.resolve(oidc)
  advance(1)
  const invalid = [
    () => syncOidc([activeOidc, activeOidc]),
    () => syncOidc([{ ...activeOidc, role: 'admin' }]),
    () => syncOidc([{ subject: local.subject, active: false }]),
    () => syncOidc([, activeOidc]),
    () => syncOidc([], { issuer: ldap.issuer }),
    () => syncOidc([], { issuer: 'unknown' }),
    () => syncOidc([], { organizationId: 'org-2' }),
    () => syncOidc([], { at: start }),
    () => syncOidc([], { at: start - 1 }),
    () => syncOidc([], { at: start + 2 }),
  ]
  for (const attempt of invalid) {
    assert.throws(attempt, { message: /^organization-directory-|^invalid-organization-directory$/ })
    assert.strictEqual(directory.resolve(oidc), first)
  }
  syncOidc([])
  assert.equal(directory.resolve(oidc), null)
  advance(300_002)
  assert.throws(() => syncOidc([activeOidc], { at: start + 2 }),
    { code: 'organization-directory-sync-time' })
  assert.equal(directory.resolve(oidc), null)
})

test('configuration rejects duplicate identities, IDs, mixed providers and injected fields', () => {
  const { options } = fixture()
  const invalid = [
    account(oidc, { id: 'duplicate-identity' }),
    account({ ...oidc, subject: 'other' }),
    account({ ...oidc, subject: 'other' }, { id: 'other', source: 'ldap' }),
    account({ ...oidc, subject: 'other' }, { id: 'other', organizationId: 'org-2' }),
    account({ ...oidc, subject: 'other' }, { id: 'other', mfa: true }),
    account({ ...oidc, subject: 'other' }, { id: 'other', sites: ['*'] }),
  ]
  for (const entry of invalid) {
    assert.throws(() => createOrganizationDirectory({
      ...options, accounts: [options.accounts[0], entry],
    }), { code: 'invalid-organization-directory' })
  }
})
