import assert from 'node:assert/strict'
import test from 'node:test'
import { canRetireAdministrator } from './recovery.mjs'

const now = 1_800_000_000_000
function manager(id, changes = {}) {
  return {
    organizationId: 'org', id, issuer: 'fixture', subject: id, label: id,
    source: 'local', enabled: true, role: 'admin', permissions: ['role.manage'],
    sites: ['site', 'second'], groups: ['group'], revision: 'r1', syncedAt: now, ...changes,
  }
}

test('retirement requires an explicit trusted positive integer clock', () => {
  const rows = [manager('owner'), manager('other')]
  assert.equal(canRetireAdministrator(rows, 'owner'), false)
  for (const clock of [null, 0, -1, now + 0.5, String(now), NaN, Infinity, Number.MAX_SAFE_INTEGER + 1]) {
    assert.equal(canRetireAdministrator(rows, 'owner', clock), false)
  }
})

test('both managers need current authority across all sources', () => {
  for (const source of ['local', 'oidc', 'ldap']) {
    for (const id of ['owner', 'other']) {
      const allowed = changes => canRetireAdministrator(
        ['owner', 'other'].map(key => manager(key, key === id ? { source, ...changes } : {})),
        'owner', now)
      assert.equal(allowed({ syncedAt: now - 300_000 }), true)
      for (const changes of [
        { syncedAt: now - 300_001 }, { syncedAt: now + 1 }, { enabled: false },
        { role: 'viewer' }, { permissions: [] },
      ]) assert.equal(allowed(changes), false)
    }
  }
})

test('a stale full manager cannot supplement two partial successors', () => {
  const rows = [
    manager('owner'), manager('old', { syncedAt: now - 300_001 }),
    manager('first', { sites: ['site'] }), manager('second', { sites: ['second'] }),
  ]
  assert.equal(canRetireAdministrator(rows, 'owner', now), false)
  assert.equal(canRetireAdministrator([...rows, manager('full')], 'owner', now), true)
})
