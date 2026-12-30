import assert from 'node:assert/strict'
import test from 'node:test'
import {
  assertError, browserRequest, command, cookie, origin, path, response, revision, withdrawal,
} from './web-fixture.mjs'
import { createWorkspaceRoleEndpoint, serveRole } from './web.mjs'

const { organizationId, memberId, scopeRevision } = command
const target = { organizationId, memberId }
const permissions = ['device.read', 'export']
const inspected = { ...target, revision, permissions }
const receipt = { memberId, permission: withdrawal.permission, generation: 7 }

function monitor(overrides = {}) {
  const calls = []
  const { inspect = () => inspected, withdraw = () => receipt,
    current = async () => ({ scopeRevision }) } = overrides
  const endpoint = createWorkspaceRoleEndpoint({
    async workspaceCurrent(value) {
      calls.push(['current', value])
      return await current(value)
    },
    roles: {
      inspect(req, value) {
        calls.push(['inspect', req.headers.cookie, req.socket.encrypted, value])
        return inspect()
      },
      withdraw(req, value) {
        calls.push(['withdraw', req.headers.cookie, req.socket.encrypted, value])
        return withdraw()
      },
    },
  })
  return { endpoint, calls }
}

test('canonical POST passes the exact cookie and scoped role arguments to synchronous adapters', async () => {
  const { endpoint, calls } = monitor()
  const read = await response(serveRole, browserRequest('inspect', command), endpoint)
  assert.equal(read.status, 200)
  assert.deepEqual(read.body, { ...command, revision, permissions })
  const change = await response(serveRole, browserRequest('withdraw', withdrawal), endpoint)
  assert.equal(change.status, 200)
  assert.deepEqual(change.body, { ...command, permission: withdrawal.permission, generation: 7 })
  assert.deepEqual(calls, [
    ['current', cookie],
    ['inspect', cookie, true, target],
    ['current', cookie],
    ['withdraw', cookie, true, { ...target, revision, permission: withdrawal.permission }],
  ])
})

test('wire rejection never reaches current scope or role adapters', async t => {
  const body = JSON.stringify(withdrawal)
  const cases = [
    ['GET', body, { method: 'GET' }, 400],
    ['OPTIONS', body, { method: 'OPTIONS' }, 400],
    ['query', body, { url: path + '?action=withdraw' }, 400],
    ['empty query', body, { url: path + '?' }, 400],
    ['absolute URL', body, { url: origin + path }, 400],
    ['wrong path', body, { url: path + '/' }, 400],
    ['wrong origin', body, { headers: { origin: 'https://elsewhere.invalid' } }, 403],
    ['missing origin', body, { headers: { origin: undefined } }, 403],
    ['wrong host', body, { headers: { host: 'elsewhere.invalid' } }, 403],
    ['plaintext', body, { encrypted: false }, 403],
    ['wrong fetch site', body, { headers: { 'sec-fetch-site': 'same-site' } }, 403],
    ['wrong fetch mode', body, { headers: { 'sec-fetch-mode': 'no-cors' } }, 403],
    ['content type parameter', body, { headers: { 'content-type': 'application/json; charset=utf-8' } }, 400],
    ['missing action', body, { headers: { 'x-rete-role-action': undefined } }, 400],
    ['wrong action', body, { headers: { 'x-rete-role-action': 'change' } }, 400],
    ['duplicate action', body, { duplicates: [['X-Rete-Role-Action', 'withdraw']] }, 400],
    ['duplicate origin', body, { duplicates: [['Origin', origin]] }, 400],
    ['duplicate content type', body, { duplicates: [['Content-Type', 'application/json']] }, 400],
    ['duplicate cookie header', body, { duplicates: [['Cookie', cookie]] }, 400],
    ['duplicate session cookie', body, { headers: { cookie: cookie + '; ' + cookie } }, 400],
    ['extra cookie pair', body, { headers: { cookie: cookie + '; another=synthetic' } }, 400],
    ['cookie attributes', body, { headers: { cookie: cookie + '; Secure' } }, 400],
    ['duplicate body field', body.replace('{"', '{"permission":"export","'), {}, 400],
    ['escaped duplicate', body.replace('{"', '{"permi\\u0073sion":"export","'), {}, 400],
    ['noncanonical order', { permission: 'export', ...command, revision }, {}, 400],
    ['leading whitespace', ' ' + body, {}, 400],
    ['noncanonical escaping', body.replace('viewer', '\\u0076iewer'), {}, 400],
    ['lowercase hex scope only', { ...withdrawal, scopeRevision: 'A'.repeat(32) }, {}, 400],
    ['lowercase hex role revision only', { ...withdrawal, revision: 'B'.repeat(64) }, {}, 400],
    ['wrong revision length', { ...withdrawal, revision: revision.slice(1) }, {}, 400],
    ['unexpected field', { ...withdrawal, action: 'withdraw' }, {}, 400],
    ['inspect fields on withdraw', command, {}, 400],
    ['withdraw fields on inspect', body, { headers: { 'x-rete-role-action': 'inspect' } }, 400],
    ['truncated body', body.slice(0, -1), {}, 400],
    ['wrong byte count', body, { headers: { 'content-length': String(body.length + 1) } }, 400],
    ['incomplete request', body, { complete: false }, 400],
    ['invalid UTF-8', Buffer.concat([Buffer.from(body), Buffer.from([0xff])]), {}, 400],
    ['oversized body', ' '.repeat(65_536) + body, {}, 400],
  ]

  for (const [name, input, options, status] of cases) {
    await t.test(name, async () => {
      const { endpoint, calls } = monitor()
      const result = await response(serveRole, browserRequest('withdraw', input, options), endpoint)
      assertError(result, status)
      assert.deepEqual(calls, [])
    })
  }
})

test('replacement login rejects inspect before reading roles or disclosing the new scope', async () => {
  const { endpoint, calls } = monitor({ current: async () => ({ scopeRevision: 'c'.repeat(32) }) })
  assertError(await endpoint(cookie, 'inspect', command), 403)
  assert.deepEqual(calls, [['current', cookie]])
})

test('replacement login rejects withdraw before mutation or disclosure of the new scope', async () => {
  const { endpoint, calls } = monitor({ current: async () => ({ scopeRevision: 'c'.repeat(32) }) })
  assertError(await endpoint(cookie, 'withdraw', withdrawal), 403)
  assert.deepEqual(calls, [['current', cookie]])
})

test('same login with a stale role revision requires review again', async () => {
  const { endpoint, calls } = monitor({ withdraw() { throw Object.assign(new Error(), { status: 409 }) } })
  assertError(await endpoint(cookie, 'withdraw', withdrawal), 409)
  assert.deepEqual(calls, [
    ['current', cookie],
    ['withdraw', cookie, true, { ...target, revision, permission: withdrawal.permission }],
  ])
})

test('endpoint fails closed before withdrawal for missing auth, unavailable scope and excluded permissions', async () => {
  const absent = monitor({ current: async () => null })
  assertError(await absent.endpoint(cookie, 'withdraw', withdrawal), 401)
  assert.deepEqual(absent.calls, [['current', cookie]])

  const failing = monitor({ current: async () => { throw new Error('synthetic-private-scope-detail') } })
  const unavailable = await failing.endpoint(cookie, 'withdraw', withdrawal)
  assertError(unavailable, 503)
  assert.deepEqual(failing.calls, [['current', cookie]])

  const { endpoint, calls } = monitor()
  assertError(await endpoint(undefined, 'withdraw', withdrawal), 401)
  assertError(await endpoint(cookie, 'withdraw', { ...withdrawal, permission: 'session.run' }), 400)
  assertError(await endpoint(cookie, 'withdraw', { ...withdrawal, revision: 'bad' }), 400)
  assert.ok(calls.every(([name]) => name === 'current'))

  const wire = monitor()
  assertError(await response(serveRole, browserRequest('withdraw', withdrawal, {
    headers: { cookie: undefined },
  }), wire.endpoint), 401)
  assert.deepEqual(wire.calls, [])
})

test('inspect exposes only the workspace permission subset even when the adapter permits more', async () => {
  const { endpoint } = monitor({
    inspect: () => ({ ...inspected, permissions: ['device.read', 'session.run', 'export'] }),
  })
  const result = await endpoint(cookie, 'inspect', command)
  assert.equal(result.status, 200)
  assert.deepEqual({ ...result.body, permissions: [...result.body.permissions].sort() },
    { ...command, revision, permissions })
})

test('inconsistent role receipts and backend failures cannot produce an OK receipt or retry', async () => {
  const malformed = [
    { ...receipt, memberId: 'another-member' },
    { ...receipt, permission: 'device.read' },
    { ...receipt, generation: 0 },
    { ...receipt, generation: 1.5 },
    { ...receipt, generation: Number.MAX_SAFE_INTEGER + 1 },
  ]
  const failure = monitor({ withdraw() { throw new Error('synthetic-private-adapter-detail') } })
  const unavailable = await failure.endpoint(cookie, 'withdraw', withdrawal)
  assertError(unavailable, 503)
  assert.equal(failure.calls.filter(([name]) => name === 'withdraw').length, 1)

  for (const value of malformed) {
    const { endpoint, calls } = monitor({ withdraw: () => value })
    assert.deepEqual(await endpoint(cookie, 'withdraw', withdrawal), unavailable)
    assert.equal(calls.filter(([name]) => name === 'withdraw').length, 1)
  }
})

test('handler rejects out-of-scope, duplicate, and extraneous receipt data', async () => {
  const valid = { ...command, revision, permissions }
  const cases = [
    ['inspect', command, { ...valid, scopeRevision: 'c'.repeat(32) }],
    ['inspect', command, { ...valid, organizationId: 'other-org' }],
    ['inspect', command, { ...valid, permissions: ['export', 'export'] }],
    ['inspect', command, { ...valid, permissions: ['session.run'] }],
    ['inspect', command, { ...valid, detail: 'synthetic-private-detail' }],
    ['withdraw', withdrawal, { ...command, generation: 1, permission: 'device.read' }],
  ]
  for (const [action, input, body] of cases) {
    const result = await response(serveRole, browserRequest(action, input), async () => ({ status: 200, body }))
    assertError(result, 503)
  }
})
