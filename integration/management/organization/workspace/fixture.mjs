import { mkdtemp, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { createRegistry } from '../../registry.mjs'
import { fail } from '../../registry/validation.mjs'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { createWithdrawalScope } from '../role-withdrawal/scope.mjs'
import { openWithdrawalStore } from '../role-withdrawal/store.mjs'
import { createWorkspaceRoleEndpoint } from '../role-withdrawal/web.mjs'
import { createScopedDeviceEndpoint } from '../scoped-devices/endpoint.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'
import { createTeamEndpoint } from '../teams/endpoint.mjs'
import { createTeamRoster } from '../teams/roster.mjs'
import { openTeamPersistence } from '../teams/storage/database.mjs'
import { bindWorkspaceSeat, selectWorkspaceSeat, workspaceAccounts } from './seat.mjs'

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

export async function createWorkspaceFixture(t, settings) {
  const seat = selectWorkspaceSeat(settings)
  const isAdmin = seat.duty === 'admin'
  const { version } = JSON.parse(await readFile(new URL('../../../../client/package.json', import.meta.url), 'utf8'))
  const { options, login } = await signedIssuer(t)
  const { config: original } = options
  const [admin, viewer, ...otherMembers] = original.members
  const selected = { ...admin, id: seat.id, subject: seat.subject, label: seat.label }
  const members = [selected, viewer, ...otherMembers]
  const directoryAccounts = workspaceAccounts(original.organization.id, members, seat)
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
    ...original, members,
    db: join(folder, 'registry.sqlite'),
    devices: devices.map(([id, name, site], index) => ({
      id, name, site, generation: 1, fingerprint: String(index + 1).repeat(64),
    })),
  }
  registry = createRegistry(config)
  const groups = new Map()
  for (const [id, , , groupId] of devices) {
    const { editVersion } = registry.detail(selected, id).device
    registry.assign(selected, { targets: [{ id, editVersion }], changes: { group: groupId } })
    groups.set(registry.detail(selected, id).device.group.id, groupId)
  }
  for (const id of ['alpha', 'outside']) {
    const { generation, fingerprint } = config.devices.find(device => device.id === id)
    registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version })
  }
  const alphaReport = {
    state: 'normal', os: 'linux', version,
    lastReportAt: registry.detail(selected, 'alpha').device.lastReportAt,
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
      records: directoryAccounts.map(({ id, subject }) => ({ subject, active: id !== selected.id || adminActive })),
    })
  }
  syncDirectory(true)

  roleDb = new DatabaseSync(join(folder, 'roles.sqlite'))
  const withdrawalStore = openWithdrawalStore(roleDb, { organizationId, initialize: true })
  const { handle, console: orgConsole, roles, reportControl } = await createAuthenticatedOrganizationConsole({
    config, directory, registry: scopedRegistry, inventory: () => inventory, clock, withdrawalStore, enableReportControl: isAdmin,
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

  const workspace = bindWorkspaceSeat({ seat, viewer, config, orgConsole, clock, handle, login })
  return {
    ...workspace,
    roleEndpoint: isAdmin
      ? createWorkspaceRoleEndpoint({ roles, workspaceCurrent: workspace.workspaceCurrent })
      : async () => ({ status: 403, body: { error: 'role-forbidden' } }),
    teamEndpoint: createTeamEndpoint({ origin: config.origin, orgConsole, roster }),
    deviceEndpoint: createScopedDeviceEndpoint({ orgConsole, includeReport: true }),
    reportEndpoint: isAdmin ? reportControl : () => fail(403, 'report-control-denied'),
    alphaReport,
    suspendAlpha() {
      if (!isAdmin) fail(403, 'report-control-denied')
      const { revision } = registry.detail(selected, 'alpha').device.reportControl
      registry.controlReport(selected, 'alpha', { action: 'suspend', revision })
    },
    startCollectionOutage() {
      registry.close()
      registry = undefined
      registry = createRegistry({ ...config, collectionOutages: [{ site: 's1', lastConfirmedAt: null }] })
    },
    revokeDirectory: () => syncDirectory(false),
  }
}
