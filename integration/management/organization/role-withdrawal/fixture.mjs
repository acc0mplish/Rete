import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { DatabaseSync } from 'node:sqlite'
import { openStoredDirectory } from '../directory-storage/index.mjs'
import { createDirectoryRefresh } from '../directory-storage/refresh.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, incoming } from '../oidc-fixture.mjs'
import { signedIssuer } from '../scoped-devices/issuer-fixture.mjs'
import { openWithdrawalStore } from './store.mjs'

export async function withdrawalFixture(t) {
  const { options, login } = await signedIssuer(t)
  const [admin, viewer, outsideSite] = options.config.members
  const unrelated = { ...viewer, id: 'unrelated', label: 'Unrelated', subject: 'unrelated-subject' }
  const outsideGroup = { ...viewer, id: 'other-group', label: 'Other group', subject: 'other-group-subject' }
  const members = [admin, viewer, outsideSite, unrelated, outsideGroup]
  const config = { ...options.config, members }
  const organizationId = config.organization.id
  const { issuer } = config.oidc
  let now = options.clock()
  const clock = () => now
  const accounts = members.map(member => ({
    ...member, organizationId, enabled: true, source: 'oidc',
    groups: [member === outsideGroup ? 'group-2' : 'group-1'],
    permissions: member === admin
      ? ['member.read', 'role.manage', 'device.read', 'export']
      : ['member.read', 'device.read', 'export', 'session.run'],
  }))
  const directoryDb = new DatabaseSync(':memory:')
  t.after(() => directoryDb.close())
  const directory = openStoredDirectory(directoryDb, { organizationId, accounts, clock }, { initialize: true })
  const refresh = createDirectoryRefresh({
    directory, organizationId, clock,
    providers: [{
      issuer, source: 'oidc',
      read: () => ({
        issuer, organizationId, at: now,
        records: accounts.map(({ subject }) => ({ subject, active: true })),
      }),
    }],
  })
  t.after(() => refresh.close())
  const folder = await mkdtemp(join(tmpdir(), 'rete-role-withdrawal-'))
  let storeDb
  function closeStore() {
    storeDb?.close()
    storeDb = undefined
  }
  t.after(async () => {
    try {
      closeStore()
    } finally {
      await rm(folder, { recursive: true, force: true })
    }
  })

  async function openStore(controls) {
    closeStore()
    storeDb = new DatabaseSync(join(folder, 'withdrawal.sqlite'))
    const store = openWithdrawalStore(storeDb, { organizationId, ...controls })
    const integration = await createAuthenticatedOrganizationConsole({
      ...options, config, directory, clock, withdrawalStore: store,
    })

    return {
      ...integration, store,
      async loginAs(member, amr = ['pwd', 'mfa']) {
        const response = await login(integration.handle, member.subject, amr)
        assert.equal(response.tokenIssued, true)
        if (member === admin && !amr.includes('mfa')) {
          assert.equal(response.status, 403)
          assert.equal(response.headers['set-cookie'], undefined)
          return
        }
        assert.equal(response.status, 302)
        assert.equal(response.headers.location, '/')
        const cookie = cookiePair(response.headers['set-cookie'], '__Host-rete-session')
        return incoming('GET', '/synthetic-role-withdrawal', { cookie })
      },
    }
  }

  assert.deepEqual(await refresh.tick(), ['applied'])
  return {
    organizationId, directory, admin, viewer, outsideSite, unrelated, outsideGroup, openStore,
    async sync() {
      now += 60_000
      assert.deepEqual(await refresh.tick(), ['applied'])
    },
  }
}
