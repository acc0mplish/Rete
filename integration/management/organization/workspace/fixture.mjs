import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../../registry.mjs'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, incoming, request } from '../oidc-fixture.mjs'
import { createWithdrawalScope } from '../role-withdrawal/scope.mjs'
import { openWithdrawalStore } from '../role-withdrawal/store.mjs'
import { createWorkspaceRoleEndpoint } from '../role-withdrawal/web.mjs'
import { createScopedDeviceEndpoint } from '../scoped-devices/endpoint.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'
import { requireFresh } from '../session.mjs'
import { createTeamEndpoint } from '../teams/endpoint.mjs'
import { createTeamRoster } from '../teams/roster.mjs'
import { openTeamPersistence } from '../teams/storage/database.mjs'

const adminPermissions = ['member.read', 'member.assign', 'member.edit', 'device.read', 'export', 'role.manage', 'report.manage']
const sessionRevision = /^[0-9a-f]{32}$/
const devices = [
  ['alpha', '서울 업무 PC', 's1', 'group-1'],
  ['beta', '서울 지원 PC', 's1', 'group-1'],
  ['outside', 'Outside device', 's2', 'group-2'],
  ['unassigned-group', 'Other group device', 's1', 'group-3'],
]
const teams = [
  { id: 'inside', label: '운영팀', siteId: 's1', groupId: 'group-1' },
  { id: 'second', label: '기술지원팀', siteId: 's1', groupId: 'group-1' },
  { id: 'outside', label: 'Outside team', siteId: 's2', groupId: 'group-2' },
  { id: 'other-group', label: 'Other group team', siteId: 's1', groupId: 'group-3' },
]

export async function createWorkspaceFixture(t) {
  const { version } = JSON.parse(await readFile(new URL('../../../../client/package.json', import.meta.url), 'utf8'))
  const { options, login } = await signedIssuer(t)
  const { config: original } = options
  const [admin, viewer] = original.members
  const directoryAccounts = original.members.map(member => ({
    ...member, organizationId: original.organization.id, enabled: true, source: 'oidc',
    label: member === admin ? '조직 관리자' : member === viewer ? '현장 지원 담당자' : member.label,
    permissions: member === admin ? adminPermissions : ['member.read', 'device.read', 'export'],
    groups: member.id === 'hidden' ? ['group-2'] : ['group-1'],
  }))
  const folder = await mkdtemp(join(tmpdir(), 'rete-organization-workspace-'))
  let registry
  let teamDb
  let roleDb
  t.after(async () => {
    try {
      try {
        roleDb?.close()
      } finally {
        try {
          teamDb?.close()
        } finally {
          registry?.close()
        }
      }
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  const config = {
    ...original,
    db: join(folder, 'registry.sqlite'),
    devices: devices.map(([id, name, site], index) => ({
      id, name, site, generation: 1, fingerprint: String(index + 1).repeat(64),
    })),
  }
  registry = createRegistry(config)
  const groups = new Map()
  for (const [id, , , groupId] of devices) {
    const { editVersion } = registry.detail(admin, id).device
    registry.assign(admin, { targets: [{ id, editVersion }], changes: { group: groupId } })
    groups.set(registry.detail(admin, id).device.group.id, groupId)
  }
  for (const id of ['alpha', 'outside']) {
    const { generation, fingerprint } = config.devices.find(device => device.id === id)
    registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version })
  }
  const alphaReport = {
    state: 'normal', os: 'linux', version,
    lastReportAt: registry.detail(admin, 'alpha').device.lastReportAt,
  }
  const scopedRegistry = {
    controlReport(actor, id, body, expectedEditVersion) {
      return registry.controlReport(actor, id, body, expectedEditVersion)
    },
    detail(actor, id) {
      const detail = registry.detail(actor, id)
      const { group } = detail.device
      // Translate registry-generated group IDs to the synthetic directory's stable IDs.
      return { ...detail, device: { ...detail.device, group: group && { ...group, id: groups.get(group.id) } } }
    },
  }
  const inventory = devices.map(([id, , siteId, groupId]) => ({ id, siteId, groupId, generation: 1 }))
  const organizationId = config.organization.id
  let syncedAt = 0
  const clock = () => Math.max(Date.now(), syncedAt)
  const directory = createOrganizationDirectory({ organizationId, accounts: directoryAccounts, clock })
  function syncDirectory(adminActive) {
    syncedAt = Math.max(Date.now(), syncedAt + 1)
    directory.syncOidc({
      organizationId, issuer: config.oidc.issuer, at: syncedAt,
      records: directoryAccounts.map(({ id, subject }) => ({ subject, active: id !== admin.id || adminActive })),
    })
  }
  syncDirectory(true)

  roleDb = new DatabaseSync(join(folder, 'roles.sqlite'))
  const withdrawalStore = openWithdrawalStore(roleDb, { organizationId, initialize: true })
  const { handle, console: orgConsole, roles, reportControl } = await createAuthenticatedOrganizationConsole({
    config, directory, registry: scopedRegistry, inventory: () => inventory, clock, withdrawalStore, enableReportControl: true,
  })
  // The console scopes its own reads. Give the roster the same restriction store.
  const { directory: effectiveDirectory } = createWithdrawalScope({
    organizationId, directory, clock, store: withdrawalStore,
  })
  teamDb = new DatabaseSync(join(folder, 'teams.sqlite'))
  const persistence = openTeamPersistence(teamDb, organizationId)
  const roster = createTeamRoster({
    organizationId, orgConsole, directory: effectiveDirectory, teams, clock, persistence,
  })

  async function issueCookie(subject) {
    try {
      const result = await login(handle, subject, ['pwd', 'mfa'])
      if (result.status !== 302 || result.headers.location !== '/' || !result.tokenIssued) {
        throw new Error('Invalid synthetic login response')
      }
      return cookiePair(result.headers['set-cookie'], '__Host-rete-session')
    } catch {
      throw new Error('Synthetic workspace login failed')
    }
  }

  async function workspaceCurrent(cookie) {
    if (typeof cookie !== 'string') return null
    try {
      const session = await orgConsole.open(incoming('GET', '/', { cookie }))
      let review
      try {
        review = await orgConsole.review(session)
      } finally {
        await orgConsole.close(session)
      }
      const { principalId, scopeRevision, directorySyncedAt, rows } = review
      const actor = rows.find(row => row.id === principalId)
      if (principalId !== admin.id || actor?.role !== 'admin' ||
          !adminPermissions.every(permission => actor.permissions.includes(permission)) ||
          !sessionRevision.test(scopeRevision)) return null
      requireFresh({ syncedAt: directorySyncedAt }, clock())
      return { scopeRevision }
    } catch {
      return null
    }
  }

  return {
    async workspaceLogin() {
      const cookie = await issueCookie(admin.subject)
      const current = await workspaceCurrent(cookie)
      if (!current) throw new Error('Synthetic workspace login failed')
      return { cookie, scopeRevision: current.scopeRevision }
    },
    workspaceCurrent,
    async workspaceLogout(cookie, scopeRevision) {
      if (typeof scopeRevision !== 'string' || !sessionRevision.test(scopeRevision)) return false
      const current = await workspaceCurrent(cookie)
      if (current?.scopeRevision !== scopeRevision) return false
      const response = await request(handle, incoming('POST', '/auth/logout', {
        cookie, origin: config.origin, 'x-rete-session-revision': scopeRevision,
      }))
      return response.status === 204
    },
    cookie: () => issueCookie(admin.subject),
    viewerCookie: () => issueCookie(viewer.subject),
    roleEndpoint: createWorkspaceRoleEndpoint({ roles, workspaceCurrent }),
    teamEndpoint: createTeamEndpoint({ origin: config.origin, orgConsole, roster }),
    deviceEndpoint: createScopedDeviceEndpoint({ orgConsole, includeReport: true }),
    reportEndpoint: reportControl,
    alphaReport,
    suspendAlpha() {
      const { revision } = registry.detail(admin, 'alpha').device.reportControl
      registry.controlReport(admin, 'alpha', { action: 'suspend', revision })
    },
    startCollectionOutage() {
      registry.close()
      registry = undefined
      registry = createRegistry({ ...config, collectionOutages: [{ site: 's1', lastConfirmedAt: null }] })
    },
    revokeDirectory: () => syncDirectory(false),
  }
}
