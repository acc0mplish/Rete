import assert from 'node:assert/strict'
import { EventEmitter } from 'node:events'
import https from 'node:https'
import { syncBuiltinESMExports } from 'node:module'
import { createOrganizationDirectory } from '../directory.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, fixture, incoming, origin } from '../oidc-fixture.mjs'
import { createTeamEndpoint } from './endpoint.mjs'
import { createTeamRoster } from './roster.mjs'
import { noLeaks } from './checks-wire.mjs'

export const route = '/synthetic/organization/teams'
export const headers = {
  origin, 'content-type': 'application/json', 'x-rete-team-action': 'change',
}

async function inMemoryFixture(t, settings) {
  const originalServer = https.createServer
  const originalFetch = globalThis.fetch
  const issuer = 'https://localhost:19443'
  let handler
  https.createServer = (_tls, callback) => {
    handler = callback
    const server = new EventEmitter()
    server.listen = () => queueMicrotask(() => server.emit('listening'))
    server.address = () => ({ port: 19443 })
    return server
  }
  syncBuiltinESMExports()
  globalThis.fetch = async (input, init) => {
    const request = new Request(input, init)
    const url = new URL(request.url)
    if (url.origin !== issuer) throw new Error('Unexpected synthetic issuer')
    const headers = Object.fromEntries(request.headers)
    const req = incoming(request.method, url.pathname + url.search, headers)
    const body = Buffer.from(await request.arrayBuffer())
    req[Symbol.asyncIterator] = async function* () { yield body }
    let status
    let responseHeaders
    let responseBody
    await handler(req, {
      writeHead(code, fields) {
        status = code
        responseHeaders = fields
        return this
      },
      end(value) { responseBody = value },
    })
    return new Response(responseBody, { status, headers: responseHeaders })
  }
  t.after(() => { globalThis.fetch = originalFetch })
  try {
    return await fixture(t, settings)
  } finally {
    https.createServer = originalServer
    syncBuiltinESMExports()
  }
}

export async function setup(t, grants = ['member.assign', 'member.edit']) {
  const { options, login, subject, revokeDirectory, restoreDirectory } =
    await inMemoryFixture(t, { directoryAdmin: {
      permissions: ['member.read', ...grants], groups: ['group-1', 'group-3'],
    } })
  const { directory: oidcDirectory, config } = options
  const organizationId = config.organization.id
  const localDirectory = createOrganizationDirectory({
    organizationId, clock: options.clock, accounts: [{
      organizationId, id: 'other-admin', label: 'Other admin', issuer: 'local',
      subject: 'other-admin-subject', enabled: true, source: 'local', role: 'admin',
      permissions: ['member.read'], sites: ['s1'], groups: ['group-1'],
    }, {
      organizationId, id: 'unmatched', label: 'No matching team', issuer: 'local',
      subject: 'unmatched-subject', enabled: true, source: 'local', role: 'viewer',
      permissions: [], sites: ['s1'], groups: ['group-3'],
    }],
  })
  const directory = {
    resolve: oidcDirectory.resolve,
    list: () => [...oidcDirectory.list(), ...localDirectory.list()],
  }
  let elapsed = 0
  let inventoryReads = 0
  const clock = () => options.clock() + elapsed
  const { handle, console: orgConsole } = await createAuthenticatedOrganizationConsole({
    ...options, directory, clock, inventory: () => { inventoryReads++; return [] },
  })
  const teams = [
    { id: 'inside', label: 'Inside', siteId: 's1', groupId: 'group-1' },
    { id: 'second', label: 'Second', siteId: 's1', groupId: 'group-1' },
    { id: 'outside', label: 'Outside', siteId: 's2', groupId: 'group-1' },
    { id: 'other-group', label: 'Other group', siteId: 's1', groupId: 'group-2' },
  ]
  const roster = createTeamRoster({ organizationId, orgConsole, directory, teams, clock })
  const endpoint = createTeamEndpoint({ origin, orgConsole, roster })

  async function authenticate(amr, identity = subject) {
    try {
      const response = await login(handle, identity, amr)
      assert.equal(response.tokenIssued, true)
      return response
    } catch {
      throw new Error('Synthetic issuer login failed')
    }
  }
  async function signed(amr) {
    const { status, headers } = await authenticate(amr)
    return { status, issuedCookie: headers['set-cookie'] !== undefined }
  }
  async function cookie(identity) {
    const response = await authenticate(['pwd', 'mfa'], identity)
    assert.equal(response.status, 302)
    assert.ok(response.headers.location === '/')
    try {
      return cookiePair(response.headers['set-cookie'], '__Host-rete-session')
    } catch {
      throw new Error('Synthetic login did not issue a valid session cookie')
    }
  }
  async function request(method, fields, body) {
    const result = await endpoint(incoming(method, route, fields), body)
    noLeaks(result, fields.cookie ? [fields.cookie.split('=')[1]] : [])
    return result
  }
  const read = cookie => request('GET', cookie === undefined ? { origin } : { origin, cookie })
  const change = (cookie, command) => request(
    'POST', { ...headers, cookie }, JSON.stringify(command),
  )
  return {
    roster, endpoint, directory, orgConsole, clock, signed, cookie, read, change,
    age: ms => { elapsed = ms }, inventoryReads: () => inventoryReads,
    revokeDirectory, restoreDirectory,
  }
}

export function command(snapshot, action, value, memberId = 'viewer') {
  const { organizationId, principalId, scopeRevision, version } = snapshot
  return {
    organizationId, principalId, scopeRevision, version, memberId, action,
    ...(action === 'assign' ? { teamId: value } : { alias: value }),
  }
}
