import assert from 'node:assert/strict'
import test from 'node:test'
import { browserRequest, cookie, origin, response } from '../role-withdrawal/web-fixture.mjs'
import { serveReportControl } from './web.mjs'

const path = '/synthetic/organization/report-control'
const actionHeader = 'x-rete-report-action'
const binding = {
  organizationId: 'synthetic-org',
  deviceId: 'synthetic-device',
  scopeRevision: 'a'.repeat(32),
}
const write = { ...binding, revision: 'b'.repeat(64) }
const observation = Object.freeze({
  ...binding, generation: 7, suspended: true, revision: 'c'.repeat(64),
})

function request(action, input, options = {}) {
  return browserRequest(undefined, input, {
    url: path,
    ...options,
    headers: { [actionHeader]: action, ...options.headers },
  })
}

function assertDenied(result, status) {
  assert.equal(result.status, status)
  assert.equal(result.headers.connection, 'close')
  assert.equal(result.headers['x-content-type-options'], 'nosniff')
  assert.deepEqual(result.body, { error: 'report-control-denied' })
}

test('canonical requests call synchronous authority once with the exact signed request and command', async t => {
  for (const action of ['inspect', 'suspend', 'resume']) {
    await t.test(action, async () => {
      const command = action === 'inspect' ? binding : write
      const expected = Object.freeze({ ...observation, suspended: action !== 'resume' })
      const calls = []
      const result = await response(serveReportControl, request(action, command), (...args) => {
        calls.push(args)
        return expected
      })
      assert.deepEqual(calls, [[{ headers: { cookie }, socket: { encrypted: true } }, action, command]])
      assert.equal(result.status, 200)
      assert.equal(JSON.stringify(result.body), JSON.stringify(expected))
    })
  }
})

test('invalid wire and missing login never reach authority', async t => {
  const body = JSON.stringify(write)
  const cases = [
    ['GET', body, { method: 'GET' }, 400],
    ['OPTIONS', body, { method: 'OPTIONS' }, 400],
    ['query', body, { url: path + '?action=resume' }, 400],
    ['empty query', body, { url: path + '?' }, 400],
    ['absolute URL', body, { url: origin + path }, 400],
    ['wrong origin', body, { headers: { origin: 'https://elsewhere.invalid' } }, 403],
    ['missing origin', body, { headers: { origin: undefined } }, 403],
    ['wrong host', body, { headers: { host: 'elsewhere.invalid' } }, 403],
    ['plaintext', body, { encrypted: false }, 403],
    ['wrong fetch metadata', body, { headers: { 'sec-fetch-site': 'same-site' } }, 403],
    ['content type parameter', body, { headers: { 'content-type': 'application/json; charset=utf-8' } }, 400],
    ['missing action', body, { headers: { [actionHeader]: undefined } }, 400],
    ['wrong action', body, { headers: { [actionHeader]: 'Suspend' } }, 400],
    ['duplicate action', body, { duplicates: [['X-Rete-Report-Action', 'resume']] }, 400],
    ['duplicate cookie header', body, { duplicates: [['Cookie', cookie]] }, 400],
    ['duplicate session pair', body, { headers: { cookie: cookie + '; ' + cookie } }, 400],
    ['extra cookie pair', body, { headers: { cookie: cookie + '; extra=synthetic' } }, 400],
    ['cookie attributes', body, { headers: { cookie: cookie + '; Secure' } }, 400],
    ['missing cookie', body, { headers: { cookie: undefined } }, 401],
    ['duplicate body key', body.replace('{"', '{"deviceId":"synthetic-device","'), {}, 400],
    ['escaped duplicate', body.replace('{"', '{"device\\u0049d":"synthetic-device","'), {}, 400],
    ['wrong field order', { deviceId: binding.deviceId, ...write }, {}, 400],
    ['leading whitespace', ' ' + body, {}, 400],
    ['noncanonical escape', body.replace('synthetic-org', '\\u0073ynthetic-org'), {}, 400],
    ['invalid organization ID', { ...write, organizationId: 'a/b' }, {}, 400],
    ['invalid device ID', { ...write, deviceId: 'a b' }, {}, 400],
    ['uppercase scope', { ...write, scopeRevision: 'A'.repeat(32) }, {}, 400],
    ['uppercase revision', { ...write, revision: 'B'.repeat(64) }, {}, 400],
    ['short revision', { ...write, revision: 'b'.repeat(63) }, {}, 400],
    ['body action', { ...write, action: 'suspend' }, {}, 400],
    ['write without revision', binding, {}, 400],
    ['inspect with revision', write, { headers: { [actionHeader]: 'inspect' } }, 400],
    ['truncated JSON', body.slice(0, -1), {}, 400],
    ['wrong byte count', body, { headers: { 'content-length': String(body.length + 1) } }, 400],
    ['incomplete request', body, { complete: false }, 400],
    ['invalid UTF-8', Buffer.concat([Buffer.from(body), Buffer.from([0xff])]), {}, 400],
    ['oversized body', ' '.repeat(4096) + body, {}, 400],
  ]
  for (const [label, input, options, status] of cases) {
    await t.test(label, async () => {
      let calls = 0
      const result = await response(serveReportControl, request('suspend', input, options), () => {
        calls++
        return observation
      })
      assertDenied(result, status)
      assert.equal(calls, 0)
    })
  }
})

test('authority errors preserve allowed statuses with a single generic body and no retry', async () => {
  for (const [status, expected] of [
    [400, 400], [401, 401], [403, 403], [404, 404], [409, 409], [503, 503],
    [undefined, 503], ['409', 503], [500, 503],
  ]) {
    let calls = 0
    const result = await response(serveReportControl, request('suspend', write), () => {
      calls++
      throw Object.assign(new Error('synthetic-private-error'), { status })
    })
    assertDenied(result, expected)
    assert.equal(calls, 1)
  }
})

test('malformed, unbound, stale, and asynchronous results fail closed without retry', async () => {
  const malformed = [
    () => ({ ...observation, organizationId: 'other-org' }),
    () => ({ ...observation, deviceId: 'other-device' }),
    () => ({ ...observation, scopeRevision: 'd'.repeat(32) }),
    () => ({ ...observation, generation: 0 }),
    () => ({ ...observation, generation: 1.5 }),
    () => ({ ...observation, generation: Number.MAX_SAFE_INTEGER + 1 }),
    () => ({ ...observation, suspended: 'true' }),
    () => ({ ...observation, suspended: false }),
    () => ({ ...observation, revision: write.revision }),
    () => ({ ...observation, revision: 'C'.repeat(64) }),
    () => ({ ...observation, history: ['synthetic-private-history'] }),
    () => ({ generation: 7, ...observation }),
    () => Object.defineProperty({ ...observation }, 'revision', { get() { return observation.revision } }),
    async () => observation,
    async () => { throw new Error('synthetic-private-rejection') },
  ]
  for (const value of malformed) {
    let calls = 0
    const result = await response(serveReportControl, request('suspend', write), () => {
      calls++
      return value()
    })
    assertDenied(result, 503)
    assert.equal(calls, 1)
  }
})
