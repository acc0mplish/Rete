import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming } from '../oidc-fixture.mjs'
import { createVaultPolicyStore } from './vault-policy.mjs'
import { serveVaultPolicy } from './vault-policy-http.mjs'
import { vaultPolicyPath } from './vault-policy-wire.mjs'

const origin = 'https://127.0.0.1:9443'
const sessionCookie = '__Host-rete-session=' + 'S'.repeat(43)
const launchCookie = '__Secure-rete-launch=' + 'L'.repeat(43)
const scopeRevision = 'a'.repeat(32)
const otherRevision = 'b'.repeat(32)

function duty(overrides = {}) {
  return {
    organizationId: 'synthetic-org', principalId: 'admin', scopeRevision,
    duty: 'admin', directorySyncedAt: Date.now(), ...overrides,
  }
}

function buildRequest(options = {}) {
  const {
    body, payload, headers = {}, method = 'POST', path = vaultPolicyPath,
    encrypted = true, duplicates = [], complete = true,
  } = options
  const text = payload !== undefined ? payload : typeof body === 'string' ? body : JSON.stringify(body)
  const fields = {
    host: '127.0.0.1:9443', origin,
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
    'x-rete-workspace-action': 'vault-policy',
    'x-rete-session-revision': scopeRevision,
    'content-type': 'application/json',
    'content-length': String(Buffer.byteLength(text)),
    cookie: sessionCookie,
    ...headers,
  }
  const visible = Object.fromEntries(Object.entries(fields).filter(([, value]) => value !== undefined))
  const req = incoming(method, path, visible)
  req.socket.encrypted = encrypted
  req.complete = complete
  req.rawTrailers = []
  req[Symbol.asyncIterator] = async function* () {
    if (text !== undefined) yield Buffer.from(text)
  }
  for (const [name, value] of duplicates) {
    req.rawHeaders.push(name, value)
    req.headersDistinct[name.toLowerCase()].push(value)
  }
  return req
}

async function send(req, { store = createVaultPolicyStore(), workspaceDuty = async () => duty() } = {}) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers = {}) {
      assert.equal(this.status, undefined)
      this.status = status
      this.headersSent = true
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
      return this
    },
    end(body) {
      assert.equal(this.writableEnded, undefined)
      this.writableEnded = true
      this.body = body == null ? '' : String(body)
      return this
    },
  }
  await serveVaultPolicy(req, response, origin, workspaceDuty, store)
  assert.equal(response.writableEnded, true)
  return response
}

const read = body => buildRequest({ body })
const save = (revision, onePassword, bitwarden) =>
  buildRequest({ body: { action: 'save', revision, onePassword, bitwarden } })

test('authenticated admin reads and saves the workspace vault policy', async () => {
  const store = createVaultPolicyStore({ clock: () => 1_700_000_000_123 })
  const calls = []
  const workspaceDuty = async cookie => { calls.push(cookie); return duty() }

  const initial = await send(read({ action: 'read' }), { store, workspaceDuty })
  assert.equal(initial.status, 200)
  assert.equal(initial.headers['content-type'], 'application/json')
  assert.equal(initial.headers['cache-control'], 'no-store')
  assert.deepEqual(JSON.parse(initial.body), {
    policy: { version: 1, revision: 1, onePassword: false, bitwarden: false }, audit: [],
  })
  assert.deepEqual(calls, [sessionCookie])

  const saved = await send(save(1, true, true), { store, workspaceDuty })
  assert.equal(saved.status, 200)
  const expected = {
    policy: { version: 1, revision: 2, onePassword: true, bitwarden: true },
    audit: [{ revision: 2, at: 1_700_000_000_123, actor: 'admin', onePassword: true, bitwarden: true }],
  }
  assert.deepEqual(JSON.parse(saved.body), expected)
  assert.equal(calls.length, 3, 'save verifies the authenticated duty again before commit')
  assert.equal(saved.body.includes(sessionCookie.split('=')[1]), false)
  assert.equal(saved.body.includes(scopeRevision), false)

  const current = await send(read({ action: 'read' }), { store, workspaceDuty })
  assert.deepEqual(JSON.parse(current.body), expected)
})

test('vault policy keeps only the last 50 change records', () => {
  let tick = 1000
  const store = createVaultPolicyStore({ clock: () => ++tick })
  for (let index = 0; index < 55; index++) {
    const snapshot = store.save({
      revision: index + 1, onePassword: index % 2 === 0, bitwarden: index % 2 !== 0, actor: 'admin',
    })
    assert.equal(snapshot.policy.revision, index + 2)
  }
  const { policy, audit } = store.read()
  assert.equal(policy.revision, 56)
  assert.equal(audit.length, 50)
  assert.deepEqual(audit.map(entry => entry.revision), Array.from({ length: 50 }, (_, index) => index + 7))
  assert.equal(audit[0].revision, 7)
  assert.equal(audit.at(-1).revision, 56)
})

test('vault policy rejects stale revisions and rechecks duty before commit', async () => {
  const store = createVaultPolicyStore({ clock: () => 5000 })
  const workspaceDuty = async () => duty()
  const first = await send(save(1, true, false), { store, workspaceDuty })
  assert.equal(first.status, 200)
  const before = store.read()
  const stale = await send(save(1, false, true), { store, workspaceDuty })
  assert.equal(stale.status, 409)
  assert.equal(stale.headers.connection, 'close')
  assert.deepEqual(store.read(), before)

  const concurrent = createVaultPolicyStore({ clock: () => 6000 })
  const [left, right] = await Promise.all([
    send(save(1, true, false), { store: concurrent, workspaceDuty }),
    send(save(1, false, true), { store: concurrent, workspaceDuty }),
  ])
  assert.deepEqual([left.status, right.status].sort(), [200, 409])
  assert.equal(concurrent.read().policy.revision, 2)
  assert.equal(concurrent.read().audit.length, 1)

  const recheck = createVaultPolicyStore({ clock: () => 7000 })
  let calls = 0
  const expiring = async () => (++calls === 1 ? duty() : null)
  const expired = await send(save(1, true, false), { store: recheck, workspaceDuty: expiring })
  assert.equal(expired.status, 401)
  assert.equal(calls, 2)
  assert.equal(recheck.read().policy.revision, 1)

  let scopeCalls = 0
  const moving = async () => (++scopeCalls === 1 ? duty() : duty({ scopeRevision: otherRevision }))
  const moved = await send(save(1, true, false), { store: recheck, workspaceDuty: moving })
  assert.equal(moved.status, 403)
  assert.equal(recheck.read().policy.revision, 1)
  assert.equal(recheck.read().audit.length, 0)

  let readCalls = 0
  const readOnce = async () => { readCalls++; return duty() }
  const readResult = await send(read({ action: 'read' }), { store: recheck, workspaceDuty: readOnce })
  assert.equal(readResult.status, 200)
  assert.equal(readCalls, 1)
})

test('vault policy denies non-admin, expired and mismatched sessions', async () => {
  const never = async () => assert.fail('Rejected request reached workspaceDuty')
  const cases = [
    ['missing cookie', buildRequest({ body: { action: 'read' }, headers: { cookie: undefined } }), never, [401]],
    ['signed out', read({ action: 'read' }), async () => null, [401]],
    ['stale directory', read({ action: 'read' }), async () => duty({ directorySyncedAt: Date.now() - 300_001 }), [401]],
    ['roster duty', read({ action: 'read' }), async () => duty({ duty: 'roster', principalId: 'roster-admin' }), [403]],
    ['devices duty', read({ action: 'read' }), async () => duty({ duty: 'devices', principalId: 'device-reader' }), [403]],
    ['scope mismatch', read({ action: 'read' }), async () => duty({ scopeRevision: otherRevision }), [403]],
    ['invalid duty', read({ action: 'read' }), async () => ({ ...duty(), extra: true }), [503]],
    ['launch cookie', buildRequest({ body: { action: 'read' }, headers: { cookie: sessionCookie + '; ' + launchCookie } }), never, [400]],
    ['plaintext', buildRequest({ body: { action: 'read' }, encrypted: false }), never, [403]],
    ['wrong host', buildRequest({ body: { action: 'read' }, headers: { host: 'localhost:9443' } }), never, [403]],
    ['cross site', buildRequest({ body: { action: 'read' }, headers: { 'sec-fetch-site': 'cross-site' } }), never, [403]],
    ['wrong origin', buildRequest({ body: { action: 'read' }, headers: { origin: 'https://other.invalid' } }), never, [403]],
  ]
  for (const [name, req, workspaceDuty, statuses] of cases) {
    const response = await send(req, { workspaceDuty })
    assert.ok(statuses.includes(response.status), name + ': unexpected status ' + response.status)
    assert.equal(response.body, '', name + ': denial body should be empty')
    assert.equal(response.headers.connection, 'close', name)
    assert.equal(response.headers['set-cookie'], undefined, name)
  }
})

test('vault policy rejects malformed strict requests before reading duty', async () => {
  const never = async () => assert.fail('Malformed request reached workspaceDuty')
  const cases = [
    ['method', { body: { action: 'read' }, method: 'GET' }],
    ['query', { body: { action: 'read' }, path: vaultPolicyPath + '?x=1' }],
    ['wrong action', { body: { action: 'read' }, headers: { 'x-rete-workspace-action': 'other' } }],
    ['missing action', { body: { action: 'read' }, headers: { 'x-rete-workspace-action': undefined } }],
    ['bad revision', { body: { action: 'read' }, headers: { 'x-rete-session-revision': 'A'.repeat(32) } }],
    ['missing revision', { body: { action: 'read' }, headers: { 'x-rete-session-revision': undefined } }],
    ['wrong content type', { body: { action: 'read' }, headers: { 'content-type': 'text/plain' } }],
    ['missing content type', { body: { action: 'read' }, headers: { 'content-type': undefined } }],
    ['zero length', { body: { action: 'read' }, headers: { 'content-length': '0' } }],
    ['padded length', { body: { action: 'read' }, headers: { 'content-length': '015' } }],
    ['oversize length', { body: { action: 'read' }, headers: { 'content-length': '4097' } }],
    ['short length', { body: { action: 'read' }, headers: { 'content-length': '5' } }],
    ['long length', { body: { action: 'read' }, headers: { 'content-length': '999' } }],
    ['duplicate header', { body: { action: 'read' }, duplicates: [['Content-Type', 'application/json']] }],
    ['chunked', { body: { action: 'read' }, headers: { 'transfer-encoding': 'chunked' } }],
    ['incomplete', { body: { action: 'read' }, complete: false }],
    ['invalid json', { payload: '{' }],
    ['trailing json', { payload: '{"action":"read"}{}' }],
    ['array body', { body: [] }],
    ['null body', { body: null }],
    ['unknown action', { body: { action: 'write' } }],
    ['extra read field', { body: { action: 'read', extra: true } }],
    ['missing save field', { body: { action: 'save', revision: 1, onePassword: true } }],
    ['extra save field', { body: { action: 'save', revision: 1, onePassword: true, bitwarden: false, extra: true } }],
    ['zero revision', { body: { action: 'save', revision: 0, onePassword: true, bitwarden: false } }],
    ['float revision', { body: { action: 'save', revision: 1.5, onePassword: true, bitwarden: false } }],
    ['string revision', { body: { action: 'save', revision: '1', onePassword: true, bitwarden: false } }],
    ['numeric onePassword', { body: { action: 'save', revision: 1, onePassword: 1, bitwarden: false } }],
    ['string bitwarden', { body: { action: 'save', revision: 1, onePassword: true, bitwarden: 'false' } }],
  ]
  for (const [name, options] of cases) {
    const response = await send(buildRequest(options), { workspaceDuty: never })
    assert.equal(response.status, 400, name + ': unexpected status ' + response.status)
    assert.equal(response.body, '', name)
    assert.equal(response.headers.connection, 'close', name)
  }
})
