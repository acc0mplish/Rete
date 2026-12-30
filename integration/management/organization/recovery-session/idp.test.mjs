import assert from 'node:assert/strict'
import test from 'node:test'
import { createKeycloakRecovery } from './idp.mjs'

const issuer = 'https://idp.example.test/realms/synthetic'
const host = 'https://idp.example.test'
const subject = '1f0c7a52-8f3e-4c1a-9d2b-0a1b2c3d4e5f'
const serverToken = 'synthetic-server-token'
const now = 1_800_000_000_000
const expiresAt = now + 300_000
const request = { issuer, subject, expiresAt }

function account(overrides = {}) {
  return { id: subject, enabled: true, emailVerified: true, email: 'target@example.test', ...overrides }
}

function harness({ get = null, put = null, timeoutMs = 50, clock = () => now, accessToken } = {}) {
  const state = { calls: [], tokenCalls: 0 }
  const fetchImpl = async (url, init) => {
    state.calls.push({ url, init })
    if (init.method === 'GET') {
      return typeof get === 'function' ? get(url, init) :
        get ?? new Response(JSON.stringify(account()), { status: 200 })
    }
    if (init.method === 'PUT') {
      return typeof put === 'function' ? put(url, init) : put ?? new Response(null, { status: 204 })
    }
    return new Response(null, { status: 405 })
  }
  const provider = createKeycloakRecovery({
    issuer,
    now: clock,
    fetchImpl,
    timeoutMs,
    accessToken: async signal => {
      state.tokenCalls++
      return accessToken ? accessToken(signal) : serverToken
    },
  })
  return { provider, state }
}

test('provider is frozen and rejects unsafe or incomplete configuration', () => {
  const valid = { issuer, accessToken: async () => serverToken, fetchImpl: async () => new Response(null, { status: 204 }) }
  const provider = createKeycloakRecovery(valid)
  assert.deepEqual(Object.keys(provider), ['send'])
  assert.equal(Object.isFrozen(provider), true)
  assert.equal(provider.send.constructor.name, 'AsyncFunction')
  assert.doesNotThrow(() => createKeycloakRecovery({ ...valid, issuer: `${host}/auth/realms/synthetic` }))
  for (const bad of [
    undefined, null, 'https://idp.example.test/realms/synthetic',
    { ...valid, issuer: 'http://idp.example.test/realms/synthetic' },
    { ...valid, issuer: `${issuer}/` },
    { ...valid, issuer: `${issuer}?x=1` },
    { ...valid, issuer: `${issuer}#fragment` },
    { ...valid, issuer: `${issuer}?` },
    { ...valid, issuer: 'https://user:pass@idp.example.test/realms/synthetic' },
    { ...valid, issuer: `${host}/realms/` },
    { ...valid, issuer: `${host}/realms/..` },
    { ...valid, issuer: `${host}/realms/../synthetic` },
    { ...valid, issuer: `${host}/realms/synthetic/extra` },
    { ...valid, issuer: `${host}/realms/%2e%2e` },
    { ...valid, issuer: `${host}/other/synthetic` },
    { ...valid, issuer: `HTTP://idp.example.test/realms/synthetic` },
    { ...valid, issuer: 42 },
    { ...valid, accessToken: 'token' },
    { ...valid, fetchImpl: null },
    { ...valid, timeoutMs: 0 },
    { ...valid, now: 'clock' },
  ]) {
    assert.throws(() => createKeycloakRecovery(bad),
      error => error?.code === 'invalid-keycloak-recovery' && error?.status === 400)
  }
})

test('executes ONE PUT UPDATE_PASSWORD email for the verified account and succeeds only on 204', async () => {
  let tokenCalls = 0
  const calls = []
  const provider = createKeycloakRecovery({
    issuer,
    now: () => now,
    fetchImpl: async (url, init) => {
      calls.push({ url, init })
      return init.method === 'GET' ?
        new Response(JSON.stringify(account()), { status: 200 }) : new Response(null, { status: 204 })
    },
    accessToken: async () => {
      tokenCalls++
      return serverToken
    },
  })
  const spoofed = {
    ...request, accessToken: 'request-token', email: 'attacker@evil.test', url: 'https://evil.test/',
    redirectUri: 'https://evil.test/callback',
  }
  assert.equal(await provider.send(spoofed), true)
  assert.equal(calls.length, 2)
  assert.equal(tokenCalls, 1)
  const [lookup, execute] = calls
  assert.equal(lookup.url, `${host}/admin/realms/synthetic/users/${subject}`)
  assert.equal(lookup.init.method, 'GET')
  assert.equal(execute.url, `${host}/admin/realms/synthetic/users/${subject}/execute-actions-email?lifespan=300`)
  assert.equal(execute.init.method, 'PUT')
  assert.equal(execute.init.body, '["UPDATE_PASSWORD"]')
  assert.deepEqual([...new URL(execute.url).searchParams.keys()], ['lifespan'])
  for (const { url, init } of calls) {
    assert.equal(new URL(url).origin, host)
    assert.equal(init.redirect, 'manual')
    assert.ok(init.signal instanceof AbortSignal)
    assert.equal(new Headers(init.headers).get('authorization'), `Bearer ${serverToken}`)
  }
  assert.equal(execute.init.body.includes('attacker@evil.test'), false)
  assert.equal(calls.some(call => call.url.includes('evil.test')), false)
})

test('send arguments are validated before any token or network call', async () => {
  const { provider, state } = harness()
  for (const input of [
    null, undefined, 'request', [],
    { ...request, issuer: `${issuer}/` },
    { ...request, issuer: `${host}/realms/other` },
    { ...request, subject: '../admin' }, { ...request, subject: 'a/b' },
    { ...request, subject: '..' }, { ...request, subject: '.hidden' },
    { ...request, subject: '' }, { ...request, subject: 'a b' },
    { ...request, subject: 'a%2Fb' }, { ...request, subject: 'a?b' },
    { ...request, subject: 42 }, { ...request, subject: 'a'.repeat(129) },
    { ...request, expiresAt: now }, { ...request, expiresAt: now - 1 },
    { ...request, expiresAt: now + 0.5 }, { ...request, expiresAt: String(expiresAt) },
  ]) assert.equal(await provider.send(input), false, JSON.stringify(input))
  assert.equal(state.calls.length, 0)
  assert.equal(state.tokenCalls, 0)
})

test('lookup requires id=subject, enabled flag, verified email and no federation', async () => {
  for (const [payload, expected] of [
    [account({ id: 'another-id' }), false],
    [account({ enabled: false }), false],
    [account({ enabled: 'true' }), false],
    [account({ emailVerified: false }), false],
    [account({ emailVerified: undefined }), false],
    [account({ email: '' }), false],
    [account({ email: undefined }), false],
    [account({ email: 'not-an-email' }), false],
    [account({ email: 'a@b.test, c@d.test' }), false],
    [account({ email: 'a@b.test\n' }), false],
    [account({ federationLink: 'ldap://directory.test' }), false],
    [account({ federationLink: {} }), false],
    [account({ federatedIdentities: [{ identityProvider: 'ldap', userId: '1' }] }), false],
    [account({ federatedIdentities: 'ldap' }), false],
    [account({ federationLink: null, federatedIdentities: [] }), true],
    [{ ...account(), requiredActions: ['CONFIGURE_TOTP'] }, true],
  ]) {
    const { provider, state } = harness({ get: new Response(JSON.stringify(payload), { status: 200 }) })
    assert.equal(await provider.send(request), expected, JSON.stringify(payload))
    assert.equal(state.calls.length, expected ? 2 : 1)
  }
  for (const reply of [
    new Response(null, { status: 404 }),
    new Response(JSON.stringify(account()), { status: 201 }),
    new Response('not-json', { status: 200 }),
    new Response('[]', { status: 200 }),
    new Response('null', { status: 200 }),
    new Response(JSON.stringify(account()), { status: 302, headers: { location: `${host}/login` } }),
    { status: 200, redirected: true, type: 'basic', text: async () => JSON.stringify(account()) },
    { status: 200, redirected: false, type: 'opaqueredirect', text: async () => JSON.stringify(account()) },
    new Response(JSON.stringify({ ...account(), padding: 'x'.repeat(70_000) }), { status: 200 }),
  ]) {
    const { provider, state } = harness({ get: reply })
    assert.equal(await provider.send(request), false)
    assert.equal(state.calls.length, 1)
  }
})

test('execute returns true only on 204, without retries or token leakage', async () => {
  for (const status of [200, 201, 202, 204, 205, 302, 400, 401, 404, 500]) {
    const reply = status === 204 ? new Response(null, { status: 204 }) :
      new Response(null, { status, ...(status === 302 && { headers: { location: `${host}/next` } }) })
    const { provider, state } = harness({ put: reply })
    assert.equal(await provider.send(request), status === 204, String(status))
    assert.equal(state.calls.length, 2)
  }
  {
    const { provider, state } = harness({ put: { status: 204, redirected: true, type: 'basic' } })
    assert.equal(await provider.send(request), false)
    assert.equal(state.calls.length, 2)
  }
  for (const token of [undefined, '', 'has space', 'line\nbreak', 42]) {
    const { provider, state } = harness({ accessToken: () => token })
    assert.equal(await provider.send(request), false)
    assert.equal(state.tokenCalls, 1)
    assert.equal(state.calls.length, 0)
  }
  const secret = 'synthetic-secret-token-value'
  {
    const { provider, state } = harness({ accessToken: () => { throw new Error(secret) } })
    assert.equal(await provider.send(request), false)
    assert.equal(state.calls.length, 0)
  }
  {
    const { provider, state } = harness({ get: async () => { throw new Error(secret) } })
    assert.equal(await provider.send(request), false)
    assert.equal(state.calls.length, 1)
  }
  {
    const { provider, state } = harness({ put: async () => { throw new Error(secret) } })
    assert.equal(await provider.send(request), false)
    assert.equal(state.calls.length, 2)
  }
})

test('lifespan is bounded by the approval expiry and at most 600 seconds', async () => {
  async function lifespanFor(expiry) {
    const { provider, state } = harness()
    if (!(await provider.send({ issuer, subject, expiresAt: expiry }))) {
      return { ok: false, calls: state.calls.length }
    }
    const url = new URL(state.calls[1].url)
    assert.deepEqual([...url.searchParams.keys()], ['lifespan'])
    return { ok: true, lifespan: Number(url.searchParams.get('lifespan')), calls: state.calls.length }
  }
  assert.deepEqual(await lifespanFor(now + 3_600_000), { ok: true, lifespan: 600, calls: 2 })
  assert.deepEqual(await lifespanFor(now + 600_000), { ok: true, lifespan: 600, calls: 2 })
  assert.deepEqual(await lifespanFor(now + 300_000), { ok: true, lifespan: 300, calls: 2 })
  assert.deepEqual(await lifespanFor(now + 61_500), { ok: true, lifespan: 61, calls: 2 })
  assert.deepEqual(await lifespanFor(now + 1_999), { ok: true, lifespan: 1, calls: 2 })
  assert.deepEqual(await lifespanFor(now + 999), { ok: false, calls: 1 })
  assert.deepEqual(await lifespanFor(now), { ok: false, calls: 0 })
  const { provider, state } = harness({ clock: Date.now })
  assert.equal(await provider.send({ issuer, subject, expiresAt: Date.now() + 120_000 }), true)
  const bounded = Number(new URL(state.calls[1].url).searchParams.get('lifespan'))
  assert.ok(bounded >= 1 && bounded <= 120)
  state.calls.length = 0
  assert.equal(await provider.send({ issuer, subject, expiresAt: Date.now() + 3_600_000 }), true)
  assert.equal(Number(new URL(state.calls[1].url).searchParams.get('lifespan')), 600)
})

test('requests time out, abort, refuse redirects and never retry', async () => {
  let aborted = false
  {
    const { provider, state } = harness({
      timeoutMs: 20,
      get: (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        }, { once: true })
      }),
    })
    assert.equal(await provider.send(request), false)
    assert.equal(aborted, true)
    assert.equal(state.calls.length, 1)
    assert.equal(state.calls[0].init.redirect, 'manual')
  }
  {
    const { provider, state } = harness({ timeoutMs: 20, get: () => new Promise(() => {}) })
    assert.equal(await provider.send(request), false)
    assert.equal(state.calls.length, 1)
  }
  {
    let aborts = 0
    const { provider, state } = harness({
      timeoutMs: 20,
      put: (url, init) => new Promise((resolve, reject) => {
        init.signal.addEventListener('abort', () => {
          aborts++
          reject(new Error('aborted'))
        }, { once: true })
      }),
    })
    assert.equal(await provider.send(request), false)
    assert.equal(aborts, 1)
    assert.equal(state.calls.length, 2)
  }
})

test('token callback is bounded by the deadline, abortable and checked for expiry before lookup', async () => {
  {
    const { provider, state } = harness({ timeoutMs: 20, accessToken: () => new Promise(() => {}) })
    const started = Date.now()
    assert.equal(await provider.send(request), false)
    assert.ok(Date.now() - started < 1_000)
    assert.equal(state.tokenCalls, 1)
    assert.equal(state.calls.length, 0)
  }
  {
    let aborted = false
    let sawSignal = false
    const { provider, state } = harness({
      timeoutMs: 20,
      accessToken: signal => {
        sawSignal = signal instanceof AbortSignal
        return new Promise((resolve, reject) => signal.addEventListener('abort', () => {
          aborted = true
          reject(new Error('aborted'))
        }, { once: true }))
      },
    })
    assert.equal(await provider.send(request), false)
    assert.equal(sawSignal, true)
    assert.equal(aborted, true)
    assert.equal(state.calls.length, 0)
  }
  {
    let current = now
    const { provider, state } = harness({
      clock: () => current,
      accessToken: () => { current = expiresAt; return serverToken },
    })
    assert.equal(await provider.send(request), false)
    assert.equal(state.tokenCalls, 1)
    assert.equal(state.calls.length, 0)
  }
})
