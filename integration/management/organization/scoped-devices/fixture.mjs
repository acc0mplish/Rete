import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, resolve } from 'node:path'
import { createInterface } from 'node:readline'
import { fileURLToPath } from 'node:url'
import { createRegistry } from '../../registry.mjs'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, incoming } from '../oidc-fixture.mjs'
import { createScopedDeviceEndpoint } from './endpoint.mjs'
import { signedIssuer } from './issuer-fixture.mjs'

const grants = ['member.read', 'device.read', 'export']
const deviceSpecs = [
  ['alpha', 'Shared device', 's1', 'group-1'],
  ['beta', 'Shared device', 's1', 'group-1'],
  ['outside', 'Outside device', 's2', 'group-2'],
  ['unassigned-group', 'Other group device', 's1', 'group-3'],
]

async function buildFixture(t, permissions, httpsOnly = false) {
  const issuer = await signedIssuer(t)
  const { config: original } = issuer.options
  const admin = original.members[0]
  const config = { ...original, members: [...original.members] }
  const directoryAccounts = original.members.map(member => ({
    ...member, organizationId: config.organization.id, enabled: true, source: 'oidc',
    groups: ['group-1'], permissions: member === admin ? permissions : grants,
  }))
  const folder = await mkdtemp(join(tmpdir(), 'rete-scoped-devices-'))
  let registry
  t.after(async () => {
    try {
      registry?.close()
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })
  const devices = deviceSpecs.map(([id, name, site], index) => ({
    id, name, site, generation: 1, fingerprint: String(index + 1).repeat(64),
  }))
  const groups = new Map()
  function reopen() {
    registry?.close()
    registry = undefined
    registry = createRegistry({ ...config, db: join(folder, 'registry.sqlite'), devices })
    for (const [id, , , alias] of deviceSpecs) {
      const { editVersion, group } = registry.detail(admin, id).device
      if (group?.label !== alias) {
        registry.assign(admin, { targets: [{ id, editVersion }], changes: { group: alias } })
      }
      groups.set(registry.detail(admin, id).device.group.id, alias)
    }
  }
  reopen()
  const scopedRegistry = {
    detail(actor, id) {
      const detail = registry.detail(actor, id)
      const { group } = detail.device
      return { ...detail, device: { ...detail.device, group: group && { ...group, id: groups.get(group.id) } } }
    },
  }

  let elapsed = 0
  const clock = () => Date.now() + elapsed
  const organizationId = config.organization.id
  const directory = createOrganizationDirectory({ organizationId, accounts: directoryAccounts, clock })
  function sync(active) {
    directory.syncOidc({
      organizationId, issuer: config.oidc.issuer, at: clock(),
      records: directoryAccounts.map(({ id, subject }) => ({ subject, active: id !== 'admin' || active })),
    })
  }
  sync(true)
  let targets = deviceSpecs.map(([id, , siteId, groupId]) => ({ id, siteId, groupId, generation: 1 }))
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole({
    config, directory, registry: scopedRegistry, inventory: () => targets, clock,
  })
  const endpoint = createScopedDeviceEndpoint({ orgConsole })
  async function issueCookie(subject, amr = ['pwd', 'mfa']) {
    try {
      const result = await issuer.login(handle, subject, amr)
      assert.ok(result.status === 302 && result.tokenIssued && result.headers.location === '/')
      return cookiePair(result.headers['set-cookie'], '__Host-rete-session')
    } catch {
      throw new Error('Synthetic device login failed')
    }
  }
  function revoke() {
    // Watermarks require a strictly newer sync, including same-millisecond callers.
    elapsed++
    sync(false)
  }
  if (httpsOnly) return { endpoint, clock, cookie: () => issueCookie(admin.subject), revokeDirectory: revoke }

  async function signer(subject, amr) {
    const cookie = await issueCookie(subject, amr)
    return (command, encrypted = true) => {
      const req = incoming('POST', '/', { cookie })
      req.socket.encrypted = encrypted
      return endpoint(req, command)
    }
  }
  const request = await signer(admin.subject)
  return {
    request,
    revoke,
    signer,
    endpoint,
    age: ms => { elapsed += ms },
    loseRole() { config.members[0] = { ...admin, role: 'viewer' } },
    replaceAlpha() {
      devices[0] = { ...devices[0], generation: 2, fingerprint: '5'.repeat(64) }
      reopen()
    },
    refreshAlpha() {
      targets = targets.map(target => target.id === 'alpha' ? { ...target, generation: 2 } : target)
    },
  }
}

export async function deviceFixture(t) {
  const { request, revoke } = await buildFixture(t, grants)
  return { request, revoke }
}

export const deviceTestFixture = (t, permissions = grants) => buildFixture(t, permissions)

export const deviceHttpsFixture = t => buildFixture(t, grants, true)

async function dialogue() {
  const cleanups = []
  try {
    const fixture = await deviceFixture({ after: fn => cleanups.push(fn) })
    const lines = createInterface({ input: process.stdin, crlfDelay: Infinity })
    for await (const line of lines) {
      let command
      try {
        command = JSON.parse(line)
      } catch {
        process.stdout.write(JSON.stringify({ status: 400, body: { error: 'invalid-device-command' } }) + '\n')
        continue
      }
      let result
      if (command?.op === 'revoke' && Object.keys(command).length === 1) {
        await fixture.revoke()
        result = { status: 204 }
      } else {
        result = await fixture.request(command)
      }
      process.stdout.write(JSON.stringify(result) + '\n')
    }
  } finally {
    for (const cleanup of cleanups.reverse()) await cleanup()
  }
}

if (process.argv[1] && resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  try {
    await dialogue()
  } catch {
    process.exitCode = 1
  }
}
