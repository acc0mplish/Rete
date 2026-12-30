import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { createRegistry } from '../../registry.mjs'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, incoming, origin, request } from '../oidc-fixture.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'

const deviceId = 'job-device'
const grants = ['member.read', 'device.read', 'policy.release', 'session.run', 'request.approve', 'export', 'role.manage']

export async function setup(t, jobAudit = () => true) {
  const { options, login } = await signedIssuer(t)
  const { oidc, organization, sites } = options.config
  const organizationId = organization.id
  const members = ['admin', 'reviewer', 'viewer'].map(id => ({
    id, issuer: oidc.issuer, subject: id + '-subject', label: id,
    role: id === 'viewer' ? 'viewer' : 'admin', sites: sites.map(site => site.id),
  }))
  const [admin] = members
  const folder = await mkdtemp(join(tmpdir(), 'rete-job-session-'))
  let registry
  t.after(async () => {
    try {
      registry?.close()
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  const config = { ...options.config, members, db: join(folder, 'registry.sqlite') }
  let target = { id: deviceId, name: 'Synthetic job target', site: 's1', generation: 1, fingerprint: '1'.repeat(64) }
  const scopeReference = {
    id: 'scope-reference', name: 'Synthetic scope reference', site: 's2', generation: 1, fingerprint: 'f'.repeat(64),
  }
  const excluded = {
    id: 'excluded-device', name: 'Synthetic excluded target', site: 's1', generation: 1, fingerprint: 'e'.repeat(64),
  }
  const groupLabels = { s1: 'Initial group', s2: 'Moved group' }
  let rows
  function reopen() {
    registry?.close()
    registry = undefined
    config.devices = [target, scopeReference, excluded]
    registry = createRegistry(config)
    rows = config.devices.map(({ id, site: siteId, generation }) => {
      const label = id === excluded.id ? 'Excluded group' : groupLabels[siteId]
      const { editVersion, group } = registry.detail(admin, id).device
      if (group?.label !== label) {
        registry.assign(admin, { targets: [{ id, editVersion }], changes: { group: label } })
      }
      const groupId = registry.detail(admin, id).device.group.id
      return { id, generation, siteId, groupId }
    })
  }
  reopen()

  let now = options.clock()
  const clock = () => now
  const advance = ms => { now += ms }
  const accounts = members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc',
    groups: rows.filter(row => row.id !== excluded.id).map(row => row.groupId),
    permissions: member.role === 'admin' ? grants : ['device.read'],
  }))
  const directory = createOrganizationDirectory({ organizationId, accounts, clock })
  const revoked = new Set()
  function sync() {
    directory.syncOidc({
      organizationId, issuer: oidc.issuer, at: ++now,
      records: accounts.map(({ id, subject }) => ({ subject, active: !revoked.has(id) })),
    })
  }
  sync()

  const { jobs, handle } = await createAuthenticatedOrganizationConsole({
    config, directory, clock, jobAudit, inventory: () => rows,
    registry: { detail: (...args) => registry.detail(...args) },
  })
  async function signedRequest(id, amr = ['pwd', 'mfa']) {
    const member = members.find(entry => entry.id === id)
    assert.ok(member)
    const response = await login(handle, member.subject, amr)
    assert.equal(response.tokenIssued, true)
    if (member.role === 'admin' && !amr.includes('mfa')) {
      assert.equal(response.status, 403)
      return incoming('GET', '/')
    }
    assert.equal(response.status, 302)
    const cookie = cookiePair(response.headers['set-cookie'], '__Host-rete-session')
    return incoming('GET', '/', { cookie })
  }

  return {
    jobs, signedRequest, advance, sync,
    command: (action = 'policy.release') => ({ organizationId, deviceId, action, dueAt: now }),
    revoke(id) {
      revoked.add(id)
      sync()
    },
    async logout(req) {
      const response = await request(handle, incoming('POST', '/auth/logout', {
        origin, cookie: req.headers.cookie,
      }))
      assert.equal(response.status, 204)
    },
    move() {
      target = { ...target, site: 's2' }
      reopen()
    },
    replace() {
      const generation = target.generation + 1
      target = { ...target, generation, fingerprint: generation.toString(16).padStart(64, '0') }
      reopen()
    },
    snapshot() {
      const { editVersion, enrollment, group, history: detailHistory, reportControl } = registry.detail(admin, deviceId).device
      // The registry stamps observed history at read time.
      const history = detailHistory?.kind === 'observed'
        ? { kind: detailHistory.kind, value: detailHistory.value }
        : detailHistory
      return structuredClone({ editVersion, enrollment, group, history, reportControl, accounts: directory.list(), rows })
    },
  }
}
