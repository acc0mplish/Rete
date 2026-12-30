import assert from 'node:assert/strict'
import test from 'node:test'
import { createRegistry } from './registry.mjs'
import { createRegistryAccess } from './organization/registry-access.mjs'

const admin = { id: 'admin', role: 'admin', label: 'Operator', issuer: 'issuer', subject: 'admin', sites: [] }
const viewer = { ...admin, id: 'viewer', role: 'viewer', subject: 'viewer', sites: ['s1'] }
const now = 1_800_000_000_000
const ref = Object.freeze({})

function fixture(t) {
  const devices = ['s1', 's1', 's2', 's1'].map((site, index) => ({
    id: `pc${index + 1}`, name: `Fixture ${index + 1}`, site, generation: 1,
    fingerprint: String(index + 1).repeat(64),
  }))
  const registry = createRegistry({
    db: ':memory:', organization: { id: 'org', label: 'Synthetic' },
    sites: [{ id: 's1', label: 'First' }, { id: 's2', label: 'Second' }], devices, members: [admin, viewer],
  })
  t.after(() => registry.close())

  function assign(id, group) {
    const { editVersion } = registry.detail(admin, id).device
    assert.deepEqual(registry.assign(admin, { targets: [{ id, editVersion }], changes: {
      alias: 'private-alias', owner: 'private-owner', group,
    } }), { updated: 1 })
    return registry.detail(admin, id).device.group.id
  }

  const targets = devices.map(({ id, site, generation }, index) => ({
    id, generation, siteId: site, groupId: assign(id, index === 1 ? 'Other' : 'Support'),
  }))
  const state = {
    actor: {
      ...admin, organizationId: 'org', enabled: true, mfa: true, source: 'oidc', revision: 'rev1',
      syncedAt: now, permissions: ['device.read', 'export'], sites: ['s1'], groups: [targets[0].groupId],
    },
    now, targets, resolve: null, inventory: null,
  }
  const access = createRegistryAccess({
    registry, organizationId: 'org',
    resolveActor: key => key === ref ? (state.resolve ? state.resolve() : state.actor) : null,
    inventory: () => state.inventory ? state.inventory() : state.targets,
    clock: () => state.now,
  })
  const visible = [targets[0], targets[3]].map(({ id, siteId, groupId }) =>
    ({ id, name: devices.find(device => device.id === id).name, siteId, groupId }))
  return { access, state, visible, assign }
}

test('search, list length, direct lookup and export expose only minimal in-scope rows', t => {
  const { access, state, visible } = fixture(t)
  state.actor.groups.push(state.targets[2].groupId)
  assert.deepEqual(access.list(ref), visible)
  assert.deepEqual(access.list(ref, ' FIXTURE 4 '), [visible[1]])
  for (const term of ['pc2', 'Fixture 3', 'private-owner', 'private-alias']) {
    assert.deepEqual(access.list(ref, term), [])
  }
  for (const id of ['pc2', 'pc3', 'missing', '*']) {
    assert.throws(() => access.detail(ref, id), { status: 404, code: 'not-found' })
  }
  assert.deepEqual(access.detail(ref, 'pc1'), visible[0])
  const exported = access.exportRows(ref)
  assert.deepEqual(exported, visible)
  assert.ok(Object.isFrozen(exported) && exported.every(Object.isFrozen))
  assert.throws(() => access.list(ref, 'x'.repeat(201)), { status: 400, code: 'invalid-query' })
})

test('trusted identity, role, MFA, permissions and sync age gate registry projection', t => {
  const { access, state, visible } = fixture(t)
  const actor = state.actor
  for (const override of [
    { organizationId: 'foreign' }, { role: 'owner' }, { enabled: false }, { mfa: false },
    { permissions: ['member.read'] },
  ]) {
    state.actor = { ...actor, ...override }
    assert.throws(() => access.list(ref), { status: 403 })
  }
  assert.throws(() => access.list({ role: 'admin', mfa: true }), { status: 401 })
  state.actor = { ...actor, subject: 'ADMIN' }
  assert.deepEqual(access.list(ref), [])
  state.actor = { ...actor, ...viewer, mfa: false }
  assert.deepEqual(access.list(ref), [])
  state.actor = { ...actor, role: 'viewer', mfa: false }
  assert.deepEqual(access.list(ref), [])
  state.actor = { ...actor, permissions: ['device.read'] }
  assert.throws(() => access.exportRows(ref), { status: 403 })
  state.actor = { ...actor, permissions: ['export'] }
  assert.deepEqual(access.exportRows(ref), [])
  state.actor = actor
  state.now += 300_000
  assert.deepEqual(access.exportRows(ref), visible)
  state.now++
  assert.deepEqual(access.exportRows(ref), [])
  assert.deepEqual(access.list(ref), visible)
})

test('inventory cannot substitute another generation, site or current group assignment', t => {
  const { access, state, assign, visible } = fixture(t)
  const [target, other, remote, remaining] = state.targets
  for (const override of [{ generation: 2 }, { siteId: 's2', groupId: remote.groupId },
    { groupId: other.groupId }]) {
    state.targets = [{ ...target, ...override }, other, remote, remaining]
    state.actor.sites = ['s1', 's2']
    state.actor.groups = [target.groupId, other.groupId, remote.groupId]
    assert.throws(() => access.detail(ref, target.id), { status: 404 })
  }
  state.targets = [target, remaining]
  assign(target.id, 'Moved')
  assert.deepEqual(access.exportRows(ref), [visible[1]])
})

test('authorization and binding changes after the first read prevent stale output', t => {
  const { access, state, visible, assign } = fixture(t)
  const [target, , , remaining] = state.targets
  let resolutions = 0
  state.resolve = () => ++resolutions === 1 ? state.actor : { ...state.actor, revision: 'rev2' }
  assert.throws(() => access.detail(ref, target.id), { status: 403 })
  state.resolve = null

  let snapshots = 0
  state.inventory = () => ++snapshots === 1 ? [target, remaining] : [remaining]
  assert.deepEqual(access.list(ref), [visible[1]])

  snapshots = 0
  state.inventory = () => {
    if (++snapshots === 2) assign(target.id, 'Moved')
    return [target, remaining]
  }
  assert.deepEqual(access.list(ref), [visible[1]])

  state.inventory = () => [target, { ...target, id: 'other', siteId: 's2' }]
  assert.throws(() => access.list(ref), { status: 503, code: 'unavailable' })
})
