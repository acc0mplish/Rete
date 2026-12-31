import assert from 'node:assert/strict'
import test from 'node:test'
import { createAuth } from '../../auth.mjs'
import { createAuthenticatedOrganizationConsole } from '../oidc-console.mjs'
import { cookiePair, fixture, incoming, request } from '../oidc-fixture.mjs'

const invalidRequest = error => Number.isInteger(error?.status) && error.status === 400

function response() {
  return {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers = {}) {
      this.status = status
      this.headersSent = true
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
      return this
    },
    end() {},
  }
}

async function enabled(options) {
  return createAuthenticatedOrganizationConsole({
    ...options, recoveryAudit: () => true, recoveryProvider: { send() {} },
  })
}

test('trusted recovery provider requires audit and send and gates fresh recovery entries', async t => {
  const { options } = await fixture(t)
  for (const extra of [
    { recoveryProvider: { send() {} } },
    { recoveryAudit: () => true, recoveryProvider: {} },
    { recoveryAudit: () => true, recoveryProvider: { send: 'send' } },
    { recoveryAudit: () => true, recoveryProvider: null },
    { recoveryAudit: 'audit', recoveryProvider: { send() {} } },
  ]) {
    await assert.rejects(createAuthenticatedOrganizationConsole({ ...options, ...extra }), invalidRequest)
  }

  const auditOnly = await createAuthenticatedOrganizationConsole({ ...options, recoveryAudit: () => true })
  assert.equal(typeof auditOnly.recovery, 'object')
  assert.equal('loginFresh' in auditOnly, false)
  assert.equal('handleRecovery' in auditOnly, false)

  const integration = await enabled(options)
  assert.equal(Object.isFrozen(integration), true)
  assert.equal(typeof integration.recovery, 'object')
  assert.equal(typeof integration.loginFresh, 'function')
  assert.equal(typeof integration.handleRecovery, 'function')
})

test('fresh login adds PKCE prompt=login max_age=0 while normal login stays unchanged', async t => {
  const { options } = await fixture(t)
  const integration = await enabled(options)

  const normal = await request(integration.handle, incoming('GET', '/auth/login'))
  assert.equal(normal.status, 302)
  const normalUrl = new URL(normal.headers.location)
  assert.equal(normalUrl.searchParams.has('prompt'), false)
  assert.equal(normalUrl.searchParams.has('max_age'), false)
  assert.equal(normalUrl.searchParams.get('response_type'), 'code')
  assert.equal(normalUrl.searchParams.get('code_challenge_method'), 'S256')

  const res = response()
  assert.equal(await integration.loginFresh(incoming('GET', '/recovery/login'), res), true)
  assert.equal(res.status, 302)
  const freshUrl = new URL(res.headers.location)
  assert.equal(freshUrl.origin + freshUrl.pathname, normalUrl.origin + normalUrl.pathname)
  for (const name of ['state', 'nonce']) {
    assert.ok(freshUrl.searchParams.get(name))
    assert.notEqual(freshUrl.searchParams.get(name), normalUrl.searchParams.get(name))
  }
  assert.equal(freshUrl.searchParams.get('prompt'), 'login')
  assert.equal(freshUrl.searchParams.get('max_age'), '0')
  assert.equal(freshUrl.searchParams.get('response_type'), 'code')
  assert.equal(freshUrl.searchParams.get('scope'), 'openid')
  assert.equal(freshUrl.searchParams.get('code_challenge_method'), 'S256')
  assert.match(freshUrl.searchParams.get('code_challenge') ?? '', /^[A-Za-z0-9_-]{43}$/)
  assert.equal(freshUrl.searchParams.get('redirect_uri'), options.config.origin + '/auth/callback')
  assert.match(String(res.headers['set-cookie']), /^__Host-rete-flow=[A-Za-z0-9_-]{43};/)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['referrer-policy'], 'no-referrer')

  const plain = response()
  assert.equal(await integration.loginFresh(
    { ...incoming('GET', '/recovery/login'), socket: { encrypted: false } }, plain), false)
  assert.equal(plain.status, 403)
})

test('sessionAuthTimeMs reports signed auth_time and ignores missing, future, or invalid values', async t => {
  const { options, login, subject } = await fixture(t)
  const auth = await createAuth({
    origin: options.config.origin,
    oidc: options.config.oidc,
    members: options.config.members,
  })
  async function session(authTime) {
    const res = await login(auth.handle, subject, ['pwd', 'mfa'], {}, authTime)
    assert.equal(res.status, 302)
    assert.equal(res.tokenIssued, true)
    const cookie = cookiePair(res.headers['set-cookie'], '__Host-rete-session')
    return incoming('GET', '/', { cookie })
  }

  const past = Math.floor(Date.now() / 1000) - 60
  assert.equal(auth.sessionAuthTimeMs(await session(past)), past * 1000)
  assert.equal(auth.sessionAuthTimeMs(await session()), undefined)
  const future = Math.floor(Date.now() / 1000) + 3600
  assert.equal(auth.sessionAuthTimeMs(await session(future)), undefined)
  assert.equal(auth.sessionAuthTimeMs(await session(0)), undefined)

  const negative = await login(auth.handle, subject, ['pwd', 'mfa'], {}, -60)
  assert.equal(negative.status, 403)
  assert.equal(negative.tokenIssued, true)
  const negativeCookies = [negative.headers['set-cookie']].flat()
  assert.equal(negativeCookies.some(value =>
    typeof value === 'string' && value.startsWith('__Host-rete-session=')), false)
})
