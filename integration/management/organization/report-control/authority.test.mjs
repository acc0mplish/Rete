import assert from 'node:assert/strict'
import test from 'node:test'
import { createWorkspaceReportControl } from './authority.mjs'

const organizationId = 'synthetic-org'
const deviceId = 'alpha'
const scopeRevision = 'a'.repeat(32)
const command = Object.freeze({ organizationId, deviceId, scopeRevision })
const issuer = 'https://issuer.invalid'
const subject = 'synthetic-admin'
const generation = 7
const req = { headers: { cookie: 'fixture=admin' }, socket: { encrypted: true } }
const denied = status => ({ status, code: 'report-control-denied', message: 'report-control-denied' })

function fixture() {
  const now = 1_000_000
  const state = {
    now, login: { organizationId, issuer, subject, sessionRevision: scopeRevision, mfa: true },
    principal: {
      organizationId, id: 'admin', issuer, subject, label: 'Admin',
      role: 'admin', source: 'oidc', enabled: true, revision: 'directory-v1', syncedAt: now,
      permissions: ['device.read', 'role.manage', 'session.run', 'report.manage'],
      sites: ['s1'], groups: ['group-1'],
    },
    inventory: [
      { id: deviceId, siteId: 's1', groupId: 'group-1', generation },
      { id: 'other-group', siteId: 's1', groupId: 'group-2', generation },
      { id: 'other-site', siteId: 's2', groupId: 'group-3', generation },
    ],
    scope: 'b'.repeat(64), editVersion: 'c'.repeat(64),
    report: { id: deviceId, generation, suspended: false, revision: 'd'.repeat(64),
      events: [{ actor: 'internal-actor' }] },
    reads: [], writes: [],
  }
  const registry = {
    detail(actor, id) {
      assert.equal(actor.id, 'admin')
      state.reads.push(id)
      state.onRead?.()
      return {
        scopeRevision: state.scope, device: {
          id, site: { id: 's1' }, group: { id: 'group-1', siteId: 's1' },
          enrollment: { generation }, editVersion: state.editVersion,
          reportControl: { ...state.report }, ...state.deviceOverrides,
        },
      }
    },
    controlReport(actor, id, body, editVersion) {
      state.writes.push({ actor, id, body, editVersion })
      state.beforeWrite?.()
      if (editVersion !== state.editVersion || body.revision !== state.report.revision) {
        throw Object.assign(new Error('stale-control'), { status: 409 })
      }
      const receipt = {
        ...state.report, suspended: body.action === 'suspend',
        revision: state.report.revision === 'd'.repeat(64) ? 'e'.repeat(64) : 'f'.repeat(64),
      }
      if (!state.ignoreCommit) state.report = receipt
      return receipt
    },
  }
  const control = createWorkspaceReportControl({
    organizationId, registry, clock: () => state.now, inventory: () => state.inventory,
    authenticate: request => request.headers.cookie === req.headers.cookie ? state.login : null,
    directory: {
      resolve: identity => identity.issuer === issuer && identity.subject === subject ? state.principal : null,
    },
  })
  return { state, control, inspect: () => control(req, 'inspect', command) }
}

test('inspect, suspend and resume return only verified public fields', () => {
  const { state, control, inspect } = fixture()
  const prior = inspect()
  assert.deepEqual(Object.keys(prior), [
    'organizationId', 'deviceId', 'scopeRevision', 'generation', 'suspended', 'revision',
  ])
  assert.equal(Object.getPrototypeOf(prior), Object.prototype)
  assert.ok(Object.isFrozen(prior))
  assert.deepEqual(prior, { ...command, generation, suspended: false, revision: prior.revision })
  assert.match(prior.revision, /^[0-9a-f]{64}$/)
  assert.notEqual(prior.revision, state.report.revision)
  const suspended = control(req, 'suspend', { ...command, revision: prior.revision })
  assert.equal(suspended.suspended, true)
  assert.deepEqual(suspended, inspect())
  assert.throws(() => control(req, 'resume', { ...command, revision: prior.revision }), denied(409))
  const resumed = control(req, 'resume', { ...command, revision: suspended.revision })
  assert.deepEqual(resumed, inspect())
  assert.equal(resumed.suspended, false)
  assert.notEqual(resumed.revision, prior.revision)
  assert.deepEqual(state.writes.map(({ id, body, editVersion }) => ({ id, body, editVersion })), [
    { id: deviceId, body: { action: 'suspend', revision: 'd'.repeat(64) }, editVersion: state.editVersion },
    { id: deviceId, body: { action: 'resume', revision: 'e'.repeat(64) }, editVersion: state.editVersion },
  ])
})

test('other sites, same-site other groups and absent targets perform zero registry reads', () => {
  const { state, control } = fixture()
  for (const id of ['other-site', 'other-group', 'missing']) {
    assert.throws(() => control(req, 'inspect', { ...command, deviceId: id }), denied(404))
  }
  assert.deepEqual(state.reads, [])
  assert.deepEqual(state.writes, [])
})

test('target detail must agree with inventory before exposing state', () => {
  for (const deviceOverrides of [
    { id: 'another' }, { site: { id: 's2' } }, { group: { id: 'group-2', siteId: 's1' } },
    { group: { id: 'group-1', siteId: 's2' } }, { enrollment: { generation: generation + 1 } },
  ]) {
    const { state, inspect } = fixture()
    state.deviceOverrides = deviceOverrides
    assert.throws(inspect, denied(404))
  }
})

test('signed login, effective directory and explicit capability checks precede registry access', () => {
  for (const [status, change] of [
    [401, s => { s.login = null }],
    [403, s => { s.login.mfa = 'true' }],
    [403, s => { s.login.sessionRevision = '9'.repeat(32) }],
    [403, s => { s.login.organizationId = 'another-org' }],
    [403, s => { s.principal.source = 'ldap' }],
    [403, s => { s.principal.role = 'viewer' }],
    [403, s => { s.principal.enabled = false }],
    [403, s => { s.principal.permissions = ['role.manage', 'device.read', 'session.run'] }],
    [403, s => { s.principal.permissions = ['report.manage', 'session.run'] }],
    [409, s => { s.now += 300_001 }],
  ]) {
    const { state, inspect } = fixture()
    change(state)
    assert.throws(inspect, denied(status))
    assert.deepEqual(state.reads, [])
  }
})

test('command restricts fields and snapshots data before invoking adapters', () => {
  const { state, control, inspect } = fixture()
  const accessor = { ...command, get deviceId() { assert.fail('accessor invoked') } }
  for (const input of [{ ...command, extra: true }, accessor, { ...command, scopeRevision: 'a'.repeat(32) + '\n' }]) {
    assert.throws(() => control(req, 'inspect', input), denied(400))
  }
  const input = { ...command, revision: inspect().revision }
  state.onRead = () => { input.deviceId = 'other-group'; input.revision = '0'.repeat(64) }
  assert.equal(control(req, 'suspend', input).suspended, true)
  assert.equal(state.writes[0].id, deviceId)
})

test('changes during the last detail read prevent mutation', () => {
  for (const [status, change] of [
    [403, s => { s.login.sessionRevision = '9'.repeat(32) }],
    [403, s => { s.principal.permissions = ['device.read'] }],
    [409, s => { s.now += 300_001 }],
    [409, s => { s.editVersion = '0'.repeat(64) }],
    [404, s => { s.inventory[0].groupId = 'group-2' }],
  ]) {
    const { state, control, inspect } = fixture()
    const revision = inspect().revision
    const lastRead = state.reads.length + 2
    state.onRead = () => { if (state.reads.length === lastRead) change(state) }
    assert.throws(() => control(req, 'suspend', { ...command, revision }), denied(status))
    assert.deepEqual(state.writes, [])
  }
})

test('transaction conflict survives and a receipt without a matching commit fails closed', () => {
  for (const [status, change] of [
    [409, s => { s.beforeWrite = () => { s.editVersion = '0'.repeat(64) } }],
    [503, s => { s.ignoreCommit = true }],
  ]) {
    const { state, control, inspect } = fixture()
    const revision = inspect().revision
    change(state)
    assert.throws(() => control(req, 'suspend', { ...command, revision }), denied(status))
    assert.equal(state.writes.length, 1)
  }
})
