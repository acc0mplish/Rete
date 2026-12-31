import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createOrganizationConsole } from './organization/console.mjs'
import { dutiesPath, serveDuties } from './organization/workspace/duties-http.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'
import { launchName, sessionName } from './organization/workspace/session-headers.mjs'
import {
  actionHeader, assertDenied, revisionHeader, sessionRequest, sessionResponse, workspaceOrigin,
} from './organization/workspace/session-test-kit.mjs'

const revision = 'a'.repeat(32)
const otherRevision = 'b'.repeat(32)
const token = 'S'.repeat(43)
const sessionCookie = sessionName + '=' + token
const organizationId = 'synthetic-org'
const dutyKeys = ['organizationId', 'principalId', 'scopeRevision', 'duty', 'directorySyncedAt']
const adminDuty = () => ({
  organizationId, principalId: 'admin', scopeRevision: revision,
  duty: 'admin', directorySyncedAt: Date.now(),
})

function send(resolve, options = {}) {
  const { action = 'duties', cookie = sessionCookie, scopeRevision = revision, ...request } = options
  const req = sessionRequest(action, cookie, {
    path: dutiesPath, ...request,
    headers: { [revisionHeader]: scopeRevision, ...request.headers },
  })
  if (request.incomplete) req.complete = false
  if (request.trailers) req.rawTrailers = ['X-Trailer', 'present']
  return sessionResponse({ serve: (req, res) => serveDuties(req, res, workspaceOrigin, resolve) }, req)
}

function deny(response, status, privateValues = []) {
  assertDenied(response, [status], [revision, otherRevision, token, ...privateValues])
  assert.equal(response.body, '')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.headers['content-type'], undefined)
}

function readDuty(response) {
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/json')
  assert.equal(response.headers['cache-control'], 'no-store')
  assert.equal(response.headers['x-content-type-options'], 'nosniff')
  assert.equal(response.headers['set-cookie'], undefined)
  const duty = JSON.parse(response.body)
  assert.deepEqual(Object.keys(duty), dutyKeys)
  return duty
}

test('duties rejects noncanonical browser requests before consulting authority', async t => {
  const launch = launchName + '=' + 'L'.repeat(43)
  const cases = [
    ['cleartext', 403, { encrypted: false }],
    ['wrong host', 403, { headers: { host: '127.0.0.1:9444' } }],
    ['wrong origin port', 403, { headers: { origin: 'https://127.0.0.1:9444' } }],
    ['origin has path', 403, { headers: { origin: workspaceOrigin + '/' } }],
    ['missing origin', 403, { headers: { origin: undefined } }],
    ['same-site fetch', 403, { headers: { 'sec-fetch-site': 'same-site' } }],
    ['navigation', 403, { headers: { 'sec-fetch-mode': 'navigate' } }],
    ['nonempty destination', 403, { headers: { 'sec-fetch-dest': 'document' } }],
    ['foreign referer', 403, { headers: { referer: workspaceOrigin + '.invalid/' } }],
    ['wrong method', 400, { method: 'GET' }],
    ['duty query', 400, { path: dutiesPath + '?duty=admin' }],
    ['missing action', 400, { headers: { [actionHeader]: undefined } }],
    ['case variant action', 400, { action: 'Duties' }],
    ['padded action', 400, { action: 'duties ' }],
    ['duplicate action', 400, { duplicates: [[actionHeader, 'duties']] }],
    ['missing revision', 400, { headers: { [revisionHeader]: undefined } }],
    ['malformed revision', 400, { scopeRevision: 'A'.repeat(32) }],
    ['privilege header', 400, { headers: { 'x-rete-duty': 'admin' } }],
    ['positive length', 400, { headers: { 'content-length': '1' } }],
    ['chunked body', 400, { headers: { 'transfer-encoding': 'chunked' } }],
    ['streamed browser claims', 400, { body: '{"duty":"admin","permissions":["export"]}' }],
    ['incomplete body', 400, { incomplete: true }],
    ['trailers', 400, { trailers: true }],
    ['launch only', 400, { cookie: launch }],
    ['launch plus session', 400, { cookie: launch + '; ' + sessionCookie }],
    ['unknown cookie', 400, { cookie: sessionCookie + '; duty=admin' }],
    ['duplicate session cookie', 400, { cookie: sessionCookie + '; ' + sessionCookie }],
    ['malformed session cookie', 400, { cookie: sessionName + '=invalid' }],
    ['no cookie', 401, { headers: { cookie: undefined } }],
  ]
  for (const [name, status, options] of cases) {
    await t.test(name, async () => {
      const response = await send(() => assert.fail('Authority must not run'), options)
      deny(response, status, [launch])
    })
  }
})

test('duties accepts only canonical authority results bound to the requested revision', async t => {
  const duty = adminDuty()
  const resolve = (...args) => {
    assert.deepEqual(args, [sessionCookie])
    return duty
  }
  assert.deepEqual(readDuty(await send(resolve, {
    headers: { 'content-length': '0', referer: workspaceOrigin + '/' },
  })), duty)
  deny(await send(resolve, { scopeRevision: otherRevision }), 403)
  deny(await send(() => null), 401)
  const secret = 'private-authority-detail'
  deny(await send(() => { throw new Error(secret) }), 503, [secret])
  const cases = [
    ['unknown duty', { ...duty, duty: 'unknown' }],
    ['mismatched duty and principal', { ...duty, duty: 'devices' }],
    ['unknown principal', { ...duty, principalId: 'unknown' }],
    ['foreign organization', { ...duty, organizationId: secret }],
    ['future directory time', { ...duty, directorySyncedAt: Date.now() + 60_000 }],
    ['zero directory time', { ...duty, directorySyncedAt: 0 }],
    ['nonfinite directory time', { ...duty, directorySyncedAt: Infinity }],
    ['extra authority data', { ...duty, permissions: [secret] }],
    ['hidden authority data', Object.defineProperty({ ...duty }, 'private', { value: secret })],
    ['reordered keys', { duty: duty.duty, ...duty }],
  ]
  for (const [name, value] of cases) {
    await t.test(name, async () => deny(await send(() => value), 503, [secret]))
  }
})

test('minimal self uses current directory time and authority, ignoring request claims', async () => {
  const now = 1_800_000_000_000
  let currentTime = now
  const login = { issuer: 'synthetic-issuer', subject: 'admin-subject', sessionRevision: revision, mfa: true }
  const actor = {
    organizationId, id: 'admin', ...login, label: 'Private display label', enabled: true,
    role: 'admin', source: 'oidc', revision: 'directory-revision', syncedAt: now - 300_000,
    permissions: ['device.read'], sites: ['s1'], groups: ['group-1'],
  }
  const orgConsole = createOrganizationConsole({
    organizationId, directory: { resolve: () => actor }, authenticate: () => login,
    clock: () => currentTime,
    registry: { detail: () => assert.fail('Minimal self must not read device data') },
    inventory: () => assert.fail('Minimal self must not read inventory'),
  })
  const session = await orgConsole.open({ duty: 'admin', permissions: ['export', 'role.manage'] })
  assert.deepEqual(await orgConsole.self(session), {
    organizationId, principalId: actor.id, scopeRevision: revision, checkedAt: now,
    directorySyncedAt: actor.syncedAt, role: 'admin', permissions: ['device.read'],
  })
  currentTime += 1
  await assert.rejects(orgConsole.self(session), { status: 409, code: 'directory-stale' })
  actor.syncedAt = currentTime + 1
  await assert.rejects(orgConsole.self(session), { status: 403, code: 'organization-membership-required' })
})

test('signed workspace duties retain server-assigned identity and deny revoked authority', async t => {
  const fixture = await createWorkspaceFixture(t, { duty: 'devices' })
  const { cookie, scopeRevision } = await fixture.workspaceLogin()
  const options = { cookie, scopeRevision }
  const privateValues = [cookie, cookie.split('=')[1], scopeRevision]
  const read = overrides => send(fixture.workspaceDuty, { ...options, ...overrides })
  const duty = readDuty(await read())
  assert.deepEqual(duty, {
    organizationId, principalId: 'device-reader', scopeRevision, duty: 'devices',
    directorySyncedAt: duty.directorySyncedAt,
  })
  assert.ok(Number.isSafeInteger(duty.directorySyncedAt) && duty.directorySyncedAt > 0)
  assert.ok(Date.now() - duty.directorySyncedAt >= 0 && Date.now() - duty.directorySyncedAt <= 300_000)

  deny(await read({ body: '{"duty":"admin","principalId":"admin"}' }), 400, privateValues)
  assert.deepEqual(readDuty(await read()), duty)
  const viewer = await fixture.viewerCookie()
  deny(await read({ cookie: viewer }), 401, [...privateValues, viewer, viewer.split('=')[1]])
  fixture.revokeDirectory()
  deny(await read(), 401, privateValues)
})
