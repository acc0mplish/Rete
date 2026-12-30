import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../../registry.mjs'
import { openStoredDirectory } from '../directory-storage/index.mjs'
import { createDirectoryRefresh } from '../directory-storage/refresh.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, incoming } from '../oidc-fixture.mjs'
import { createScopedDeviceEndpoint } from '../scoped-devices/endpoint.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'
import { createTeamEndpoint } from '../teams/endpoint.mjs'
import { createTeamRoster } from '../teams/roster.mjs'
import { openTeamPersistence } from '../teams/storage/database.mjs'

const teamPath = '/synthetic/organization/teams'
const devicePath = '/synthetic/organization/devices'
const adminGrants = ['member.read', 'member.assign', 'device.read', 'policy.release', 'request.approve']
export const refreshInterval = 60_000

export async function setup(t) {
  // This issuer replaces Fetch until its test teardown. Keep one issuer and no concurrent subtests.
  const { options, login } = await signedIssuer(t)
  const folder = await mkdtemp(join(tmpdir(), 'rete-approval-restart-'))
  const original = options.config
  const organizationId = original.organization.id
  const { issuer } = original.oidc
  const requester = original.members[0]
  const reviewer = { ...requester, id: 'reviewer', subject: 'reviewer-subject', label: 'Reviewer' }
  const members = [...original.members, reviewer]
  const devices = [
    { id: 'approval-target', name: 'Approval target', site: 's1', generation: 7, fingerprint: 'a'.repeat(64) },
    { id: 'outside-target', name: 'Outside target', site: 's2', generation: 3, fingerprint: 'b'.repeat(64) },
  ]
  const config = { ...original, members, devices, db: join(folder, 'registry.sqlite') }
  let registry
  let teamDb
  let directoryDb
  let refresh

  function closeDirectory() {
    refresh?.close()
    refresh = undefined
    directoryDb?.close()
    directoryDb = undefined
  }

  t.after(async () => {
    try {
      closeDirectory()
    } finally {
      try {
        teamDb?.close()
      } finally {
        try {
          registry?.close()
        } finally {
          await rm(folder, { recursive: true, force: true })
        }
      }
    }
  })
  registry = createRegistry(config)
  const inventory = devices.map(({ id, generation, site: siteId }) => {
    const { editVersion } = registry.detail(requester, id).device
    registry.assign(requester, { targets: [{ id, editVersion }], changes: { group: 'Approval ' + siteId } })
    const groupId = registry.detail(requester, id).device.group.id
    return { id, organizationId, generation, siteId, groupId }
  })
  const [target, outside] = inventory
  const teams = [
    { id: 'inside-team', label: 'Inside team', siteId: target.siteId, groupId: target.groupId },
    { id: 'outside-team', label: 'Outside team', siteId: outside.siteId, groupId: outside.groupId },
  ]
  const accounts = members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc',
    groups: [member.sites.includes(target.siteId) ? target.groupId : outside.groupId],
    permissions: member.role === 'admin' ? adminGrants : ['device.read'],
  }))
  teamDb = new DatabaseSync(join(folder, 'teams.sqlite'))
  let now = options.clock()
  const clock = () => now
  const directoryOptions = { organizationId, accounts, clock }
  const revoked = new Set()
  const audits = []
  const jobAudit = event => {
    audits.push(event)
    return true
  }

  async function open(initialize = false) {
    directoryDb = new DatabaseSync(join(folder, 'directory.sqlite'))
    const directory = openStoredDirectory(directoryDb, directoryOptions, { initialize })
    refresh = createDirectoryRefresh({
      directory, organizationId, clock,
      providers: [{
        issuer, source: 'oidc',
        read: () => ({
          issuer, organizationId, at: clock(),
          records: accounts.map(({ id, subject }) => ({ subject, active: !revoked.has(id) })),
        }),
      }],
    })
    const { handle, console: orgConsole, jobs } = await createAuthenticatedOrganizationConsole({
      config, directory, registry, inventory: () => inventory, clock, jobAudit,
    })
    const persistence = openTeamPersistence(teamDb, organizationId)
    const roster = createTeamRoster({ organizationId, orgConsole, directory, teams, clock, persistence })
    const teamEndpoint = createTeamEndpoint({ origin: config.origin, orgConsole, roster })
    const deviceEndpoint = createScopedDeviceEndpoint({ orgConsole })

    return {
      directory, jobs,
      async cookie(member, amr = ['pwd', 'mfa']) {
        const response = await login(handle, member.subject, amr)
        assert.equal(response.tokenIssued, true)
        if (!amr.includes('mfa')) {
          assert.equal(response.status, 403)
          return
        }
        assert.equal(response.status, 302)
        assert.equal(response.headers.location, '/')
        return cookiePair(response.headers['set-cookie'], '__Host-rete-session')
      },
      client(cookie) {
        const headers = { origin: config.origin, cookie }
        return {
          jobRequest: incoming('GET', '/', { cookie }),
          teams: () => teamEndpoint(incoming('GET', teamPath, headers)),
          assign(command) {
            const body = JSON.stringify(command)
            return teamEndpoint(incoming('POST', teamPath, {
              ...headers,
              'content-type': 'application/json',
              'content-length': String(Buffer.byteLength(body)),
              'x-rete-team-action': 'change',
            }), body)
          },
          devices: command => deviceEndpoint(incoming('POST', devicePath, headers), command),
        }
      },
    }
  }

  return {
    open, closeDirectory, requester, reviewer, target, outside, organizationId, audits, clock,
    advance: ms => { now += ms },
    setRequesterActive(active) {
      if (active) revoked.delete(requester.id)
      else revoked.add(requester.id)
    },
    async refresh() {
      assert.deepEqual(await refresh.tick(), ['applied'])
    },
    teamActions() {
      return teamDb.prepare('SELECT action, status FROM team_roster_audit ORDER BY revision').all()
        .map(({ action, status }) => ({ action, status }))
    },
    installation() {
      const { id, name, site, group, enrollment, editVersion, reportControl } = registry.detail(requester, target.id).device
      return { id, name, siteId: site.id, groupId: group.id, generation: enrollment.generation, editVersion, reportControl }
    },
  }
}
