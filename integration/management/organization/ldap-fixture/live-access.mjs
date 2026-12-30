import assert from 'node:assert/strict'
import { mkdtempSync, rmSync } from 'node:fs'
import { DatabaseSync } from 'node:sqlite'
import { can } from '../access.mjs'
import { openStoredDirectory } from '../directory-storage/index.mjs'
import { createSessions } from '../session.mjs'

export const organizationId = 'synthetic-org'
const siteId = 'synthetic-site'
const groupId = 'synthetic-group'
export const viewer = Object.freeze({ issuer: 'fixture-ldap', subject: 'synthetic-viewer-01' })
const stranger = { issuer: viewer.issuer, subject: 'synthetic-stranger-01' }
const accounts = [{
  ...viewer, organizationId, id: 'member-ldap', label: 'Synthetic LDAP viewer',
  role: 'viewer', source: 'ldap', enabled: true, sites: [siteId], groups: [groupId],
  permissions: ['device.read', 'export', 'member.read'],
}]
const ldapMapping = {
  subjectAttribute: 'subject', activeAttribute: 'enabled', rolesAttribute: 'roles',
  permissionsByRole: {
    reader: ['device.read', 'role.manage'], exporter: ['export'], admin: ['member.read'],
  },
}

export function createFixtureStore(t, clock) {
  let root
  let db
  t.after(() => {
    try {
      try {
        db?.close()
      } finally {
        if (root) rmSync(root, { recursive: true, force: true })
      }
    } catch {
      throw new Error('LDAP fixture SQLite cleanup failed')
    }
  })

  function open(controls) {
    try {
      root ??= mkdtempSync('/tmp/rete-ldap-db-')
      db?.close()
      db = undefined
      db = new DatabaseSync(root + '/directory.sqlite')
    } catch {
      throw new Error('LDAP fixture SQLite open failed')
    }
    return openStoredDirectory(db, { organizationId, accounts, clock, ldapMapping }, controls)
  }

  return {
    directory: open({ initialize: true }),
    reopen: minimumGeneration => open({ minimumGeneration }),
  }
}

export function assertAccess(directory, expected) {
  const principal = directory.resolve(viewer)
  assert.equal(Boolean(principal), expected.length > 0, 'viewer availability')
  assert.equal(directory.list().length, Number(expected.length > 0), 'active directory count')
  assert.equal(directory.resolve(stranger) === null, true, 'unprovisioned subject excluded')
  assert.equal(directory.resolve({ ...viewer, issuer: 'fixture-oidc' }) === null, true,
    'foreign issuer excluded')
  if (principal) {
    assert.equal(principal.source === 'ldap' && principal.id === 'member-ldap', true,
      'resolved provisioned LDAP viewer')
    assert.equal(principal.permissions.length === expected.length &&
      expected.every(permission => principal.permissions.includes(permission)), true,
    'effective permissions must match the expected intersection')
  }
}

export function assertScopedAccess(actor, clock, exportAllowed) {
  const scope = { organizationId, siteId, groupId }
  assert.deepEqual(actor.sites, [siteId])
  assert.deepEqual(actor.groups, [groupId])
  for (const [action, allowed] of [['device.read', true], ['export', exportAllowed]]) {
    const target = { ...scope, action }
    assert.equal(can(actor, target, clock()), allowed, `same scope: ${action}`)
    assert.equal(can(actor, { ...target, siteId: 'other-site' }, clock()), false, `wrong site: ${action}`)
    assert.equal(can(actor, { ...target, groupId: 'other-group' }, clock()), false, `wrong group: ${action}`)
    assert.equal(can(actor, { ...target, organizationId: 'other-org' }, clock()), false, `wrong organization: ${action}`)
  }
  for (const action of ['member.read', 'member.assign', 'member.edit', 'role.manage', 'session.run']) {
    assert.equal(can(actor, { ...scope, action }, clock()), false, `viewer denied: ${action}`)
  }
}

const denied = (status, message) => error => error?.status === status && error?.message === message

export function fixtureSessions(directory, clock) {
  const sessions = createSessions({
    directory, organizationId, clock,
    authenticate: sessionRevision => ({ ...viewer, organizationId, mfa: false, sessionRevision }),
  })
  return {
    open: revision => sessions.open(revision),
    actor: async token => (await sessions.current(token)).resolveActor(),
    assertNoNewSession: revision => assert.rejects(() => sessions.open(revision),
      denied(403, 'organization-membership-required')),
    assertNoMembership: token => assert.rejects(() => sessions.current(token),
      denied(403, 'organization-membership-required')),
    assertChanged: token => assert.rejects(() => sessions.current(token),
      denied(401, 'organization-session-changed')),
    assertInvalid: token => assert.rejects(() => sessions.current(token),
      denied(401, 'organization-session-invalid')),
  }
}
