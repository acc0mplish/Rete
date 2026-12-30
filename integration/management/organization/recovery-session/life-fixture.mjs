import assert from 'node:assert/strict'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, fixture, incoming } from '../oidc-fixture.mjs'

export async function setup(t, recoveryAudit, { labels = {} } = {}) {
  const { options, login } = await fixture(t)
  const { config, clock } = options
  const { issuer } = config.oidc
  const organizationId = config.organization.id
  config.members = ['requester', 'reviewer', 'target'].map(id => ({
    id, issuer, subject: id + '-subject', label: labels[id] ?? id, role: 'admin', sites: ['s1'],
  }))
  const accounts = config.members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc', groups: ['group-1'],
    permissions: ['member.read', 'role.manage'],
  }))
  let now = clock()
  const time = () => now
  const advance = milliseconds => { now += milliseconds }
  const directory = createOrganizationDirectory({ organizationId, accounts, clock: time })
  function sync(disabled) {
    directory.syncOidc({
      organizationId, issuer, at: ++now,
      records: accounts.map(({ id, subject }) => ({ subject, active: id !== disabled })),
    })
  }
  sync()
  const integration = await createAuthenticatedOrganizationConsole({
    ...options, directory, clock: time, recoveryAudit,
  })
  async function signedRequest(id) {
    const response = await login(integration.handle, id + '-subject', ['pwd', 'mfa'])
    assert.equal(response.tokenIssued, true)
    assert.equal(response.status, 302)
    const cookie = cookiePair(response.headers['set-cookie'], '__Host-rete-session')
    return incoming('GET', '/', { cookie })
  }
  const snapshot = () => structuredClone({ members: config.members, rows: directory.list() })
  return { ...integration, signedRequest, sync, time, snapshot, advance }
}
