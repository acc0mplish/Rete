import assert from 'node:assert/strict'
import test from 'node:test'
import { can } from './organization/access.mjs'

const now = 1_800_000_000_000
const actor = Object.freeze({
  organizationId: 'org', id: 'principal', issuer: 'issuer', subject: 'Subject', label: 'Principal',
  role: 'admin', source: 'oidc', enabled: true, mfa: true, revision: 'rev1', syncedAt: now,
  sites: Object.freeze(['site']), groups: Object.freeze(['group']),
  permissions: Object.freeze(['member.read', 'member.assign', 'member.edit', 'device.read', 'session.run',
    'policy.release', 'request.approve', 'export', 'role.manage']),
})
const target = { organizationId: 'org', siteId: 'site', groupId: 'group', action: 'device.read' }

test('authorization needs explicit action, organization, site, group, and an enabled current identity', () => {
  assert.equal(can(actor, target, now), true)
  for (const override of [
    { organizationId: 'other' }, { siteId: 'other' }, { groupId: 'other' },
    { siteId: undefined }, { groupId: undefined }, { action: 'unknown' },
  ]) assert.equal(can(actor, { ...target, ...override }, now), false)
  for (const override of [
    { enabled: false }, { role: 'owner' }, { mfa: false }, { mfa: 'true' },
    { permissions: ['*'] }, { sites: ['*'] }, { groups: ['*'] }, { revision: '' },
    { syncedAt: now + 1 }, { syncedAt: NaN }, { syncedAt: 0 }, { source: 'unknown' },
  ]) assert.equal(can({ ...actor, ...override }, target, now), false)
  assert.equal(can(null, target, now), false)
  assert.equal(can(actor, null, now), false)
  assert.equal(can(actor, target, now + 0.1), false)
})

test('member permissions are independent of device reads and support sessions', () => {
  const viewer = { ...actor, role: 'viewer', mfa: false, permissions: ['member.read'] }
  assert.equal(can(viewer, { ...target, action: 'member.read' }, now), true)
  for (const action of actor.permissions.filter(action => action !== 'member.read')) {
    assert.equal(can(viewer, { ...target, action }, now), false, action)
  }
  assert.equal(can({ ...viewer, permissions: ['session.run'] }, { ...target, action: 'session.run' }, now), true)
})

test('non-read permissions expire after five minutes for every source', () => {
  for (const source of ['oidc', 'ldap', 'local']) {
    const directoryActor = { ...actor, source }
    for (const action of actor.permissions) {
      const requested = { ...target, action }
      assert.equal(can(directoryActor, requested, now + 300_000), true, action)
      assert.equal(can(directoryActor, requested, now + 300_001),
        action === 'device.read' || action === 'member.read', action)
    }
  }
  const requested = { ...target, action: 'session.run' }
  const local = { ...actor, source: 'local' }
  assert.equal(can(local, requested, now + 300_000), true)
  assert.equal(can({ ...local, mfa: false }, requested, now + 300_000), false)
  assert.equal(can({ ...local, permissions: [] }, requested, now + 300_000), false)
})
