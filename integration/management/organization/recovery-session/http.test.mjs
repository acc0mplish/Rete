import assert from 'node:assert/strict'
import { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { createRecoveryHandler } from './http.mjs'

const ORIGIN = 'https://console.localhost:9443'
const HOST = 'console.localhost:9443'
const H1 = '11111111-1111-4111-8111-111111111111'
const H2 = '22222222-2222-4222-8222-222222222222'
const NOW = 1_800_000_000_000
const COOKIE = '__Host-rete-session=' + 's'.repeat(43)
const SECRET = 'synthetic-recovery-secret-credential'
const validRequest = { targetId: 'target-1', reason: 'synthetic recovery reason' }
const unusedLogin = () => { throw new Error('loginFresh should not run') }

function makeRequest(action, body = {}, options = {}) {
  const payload = options.bytes ?? Buffer.from(options.rawBody ?? JSON.stringify(body))
  const headers = {
    host: HOST, origin: ORIGIN, referer: ORIGIN + '/', cookie: COOKIE,
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
    'content-type': 'application/json', 'content-length': String(payload.length),
    ...options.headers,
  }
  for (const key of Object.keys(headers)) if (headers[key] === undefined) delete headers[key]
  const req = new IncomingMessage(Object.assign(new PassThrough(), {
    encrypted: options.encrypted ?? true,
  }))
  req.method = options.method ?? 'POST'
  req.url = options.url ?? `/organization/recovery/${action}`
  req.headers = headers
  req.rawHeaders = options.rawHeaders ? [...options.rawHeaders] : Object.entries(headers).flat()
  req.headersDistinct = options.headersDistinct ??
    Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value]]))
  for (const [name, value] of options.duplicates ?? []) req.rawHeaders.push(name, value)
  req.push(payload)
  req.push(null)
  req.complete = Object.hasOwn(options, 'complete') ? options.complete : true
  return req
}

function response() {
  return {
    headers: Object.create(null), headersSent: false, writableEnded: false,
    writableFinished: false, destroyed: false, status: undefined, body: '',
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    writeHead(status, headers = {}) {
      this.status = status
      this.headersSent = true
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
      return this
    },
    end(body) {
      if (body !== undefined) this.body += String(body)
      this.writableEnded = true
      this.writableFinished = true
    },
    destroy() { this.destroyed = true },
  }
}

async function send(handler, req) {
  const res = response()
  res.handled = await handler(req, res)
  return res
}

function recoveryWith(overrides = {}) {
  const calls = []
  const defaults = {
    request: () => ({ handle: H1, requestedAt: NOW, expiresAt: NOW + 600_000 }),
    approve: () => ({ handle: H2, approvedAt: NOW + 1, expiresAt: NOW + 600_000 }),
    deliver: () => ({ handle: H2, expiresAt: NOW + 600_000 }),
    confirm: () => ({ confirmed: true }),
    cancel: () => undefined,
  }
  const recovery = {}
  for (const name of ['request', 'approve', 'deliver', 'confirm', 'cancel']) {
    recovery[name] = (...args) => {
      calls.push([name, ...args])
      return (overrides[name] ?? defaults[name])(...args)
    }
  }
  return { recovery, calls }
}

test('factory requires recovery methods, loginFresh and a canonical https origin', () => {
  const { recovery } = recoveryWith()
  const make = (changes = {}) => createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh() {}, ...changes })
  assert.equal(typeof make(), 'function')
  for (const changes of [
    { recovery: undefined }, { recovery: { ...recovery, deliver: null } },
    { origin: 'http://console.localhost:9443' }, { origin: ORIGIN + '/' },
    { origin: ORIGIN + '/path' }, { origin: ORIGIN + '?query' }, { loginFresh: null },
  ]) assert.throws(() => make(changes), error => error?.status === 400)
})

test('dispatches every action with the original request and explicit response keys', async () => {
  const { recovery, calls } = recoveryWith()
  const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
  const cases = [
    ['request', validRequest, ['target-1', 'synthetic recovery reason'],
      { handle: H1, requestedAt: NOW, expiresAt: NOW + 600_000 }],
    ['approve', { handle: H1 }, [H1], { handle: H2, approvedAt: NOW + 1, expiresAt: NOW + 600_000 }],
    ['deliver', { handle: H2 }, [H2], { handle: H2, expiresAt: NOW + 600_000 }],
    ['confirm', { handle: H2 }, [H2], { confirmed: true }],
    ['cancel', { handle: H2 }, [H2], {}],
  ]
  for (const [action, body, args, expected] of cases) {
    const req = makeRequest(action, body)
    const res = await send(handler, req)
    assert.equal(res.handled, true)
    assert.equal(res.status, 200, action)
    assert.equal(res.headers['content-type'], 'application/json')
    assert.equal(res.headers['cache-control'], 'no-store')
    assert.equal(res.headers['x-content-type-options'], 'nosniff')
    assert.deepEqual(JSON.parse(res.body), expected)
    const call = calls.at(-1)
    assert.equal(call[0], action)
    assert.strictEqual(call[1], req)
    assert.deepEqual(call.slice(2), args)
  }
})

test('awaits delivery before writing a success response', async () => {
  let entered
  let release
  const started = new Promise(resolve => { entered = resolve })
  const gate = new Promise(resolve => { release = resolve })
  const { recovery, calls } = recoveryWith({
    deliver: async () => { entered(); await gate; return { handle: H2, expiresAt: NOW + 600_000 } },
  })
  const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
  const res = response()
  let settled = false
  const pending = handler(makeRequest('deliver', { handle: H2 }), res)
    .then(value => { settled = true; return value })
  await started
  await Promise.resolve()
  assert.equal(settled, false)
  assert.equal(res.status, undefined)
  release()
  assert.equal(await pending, true)
  assert.equal(res.status, 200)
  assert.deepEqual(JSON.parse(res.body), { handle: H2, expiresAt: NOW + 600_000 })
  assert.equal(calls.length, 1)
})

test('leaves unrelated requests untouched and rejects other recovery paths and methods', async () => {
  const { recovery, calls } = recoveryWith()
  const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
  for (const url of ['/', '/organization', '/organization/recoveryX/request', '/auth/login', ORIGIN + '/']) {
    const res = await send(handler, makeRequest(null, {}, { url }))
    assert.equal(res.handled, false, url)
    assert.equal(res.status, undefined)
    assert.equal(res.body, '')
    assert.deepEqual({ ...res.headers }, {})
  }
  for (const url of [
    '/organization/recovery', '/organization/recovery/', '/organization/recovery/request?x=1',
    '/organization/recovery/request/', '/organization/recovery/request#fragment',
    '/organization/recovery/finish', '/organization/recovery/unknown',
    '/organization/recovery/request%2f', ORIGIN + '/organization/recovery/request',
  ]) {
    const res = await send(handler, makeRequest(null, {}, { url }))
    assert.equal(res.handled, true, url)
    assert.equal(res.status, 400, url)
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid-recovery-request' })
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS', 'PUT']) {
    const res = await send(handler, makeRequest('request', validRequest, { method }))
    assert.equal(res.handled, true)
    assert.equal(res.status, 405)
    assert.equal(res.headers.allow, 'POST')
    assert.equal(res.headers.connection, 'close')
    assert.deepEqual(JSON.parse(res.body), { error: 'method-not-allowed' })
  }
  assert.equal(calls.length, 0)
})

test('rejects non-TLS, cross-origin and ambiguous headers before dispatch', async () => {
  const { recovery, calls } = recoveryWith()
  const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
  const forbidden = [
    { encrypted: false }, { headers: { host: 'console.localhost:9444' } },
    { headers: { host: undefined } }, { headers: { origin: 'https://console.localhost:9444' } },
    { headers: { origin: undefined } }, { headers: { origin: ORIGIN + '/' } },
    { headers: { 'sec-fetch-site': 'same-site' } }, { headers: { 'sec-fetch-site': undefined } },
    { headers: { 'sec-fetch-mode': 'no-cors' } }, { headers: { 'sec-fetch-mode': undefined } },
    { headers: { 'sec-fetch-dest': 'document' } }, { headers: { referer: ORIGIN + '.invalid/' } },
    { headers: { referer: 'https://other.invalid/' } },
  ]
  for (const options of forbidden) {
    const res = await send(handler, makeRequest('request', validRequest, options))
    assert.equal(res.status, 403, JSON.stringify(options))
    assert.deepEqual(JSON.parse(res.body), { error: 'recovery-denied' })
  }
  const invalid = [
    { duplicates: [['Origin', ORIGIN]] }, { duplicates: [['Host', HOST]] },
    { duplicates: [['Cookie', COOKIE]] }, { duplicates: [['Content-Length', '1']] },
    { headers: { 'x-forwarded-proto': 'https' } }, { headers: { 'x-forwarded-host': HOST } },
    { headers: { forwarded: 'for=127.0.0.1' } }, { headers: { 'transfer-encoding': 'chunked' } },
    { headers: { 'connection': 'close, keep-alive' } },
    { headers: { 'content-type': 'application/json; charset=utf-8' } },
  ]
  for (const options of invalid) {
    const res = await send(handler, makeRequest('request', validRequest, options))
    assert.equal(res.status, 400, JSON.stringify(options))
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid-recovery-request' })
  }
  for (const field of ['headers', 'headersDistinct']) {
    const req = makeRequest('request', validRequest)
    if (field === 'headers') req.headers.origin = ORIGIN + '.invalid'
    else req.headersDistinct.host = ['console.localhost:9444']
    const res = await send(handler, req)
    assert.equal(res.status, 400)
  }
  assert.equal(calls.length, 0)
})

test('accepts only bounded canonical JSON with exact keys and shapes', async () => {
  const { recovery, calls } = recoveryWith()
  const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
  const valid = { targetId: 'target-1', reason: 'r'.repeat(256) }
  let res = await send(handler, makeRequest('request', valid))
  assert.equal(res.status, 200)
  calls.length = 0
  const encoded = JSON.stringify(valid)
  const big = encoded + ' '.repeat(4097 - Buffer.byteLength(encoded))
  const invalidUtf8 = Buffer.concat([
    Buffer.from('{"targetId":"t","reason":"'), Buffer.from([0xc0, 0xaf]), Buffer.from('"}'),
  ])
  const cases = [
    { headers: { 'content-type': 'application/json; charset=utf-8' } },
    { headers: { 'content-type': undefined } }, { headers: { 'content-length': undefined } },
    { headers: { 'content-length': '02' } }, { headers: { 'content-length': '1' } },
    { rawBody: big }, { rawBody: '' }, { rawBody: 'not json' }, { rawBody: '\ufeff' + encoded },
    { bytes: invalidUtf8 }, { rawBody: encoded + '{}' },
    { rawBody: '{"targetId":"t","reason":"a","reason":"b"}' },
    { rawBody: '{"targetId":"t","reason":"a","re\\u0061son":"b"}' },
    { rawBody: 'null' }, { rawBody: '[]' }, { rawBody: '"x"' }, { rawBody: '42' },
    { rawBody: JSON.stringify({ ...valid, extra: true }) },
    { rawBody: JSON.stringify({ reason: 'why' }) },
    { rawBody: JSON.stringify({ targetId: 't' }) },
    { rawBody: JSON.stringify({ targetId: 't', reason: '   ' }) },
    { rawBody: JSON.stringify({ targetId: 't', reason: 'r'.repeat(257) }) },
    { rawBody: JSON.stringify({ targetId: 't', reason: 7 }) },
    { rawBody: JSON.stringify({ targetId: 'bad id', reason: 'why' }) },
    { rawBody: JSON.stringify({ targetId: 'a'.repeat(65), reason: 'why' }) },
    { complete: null }, { complete: false },
  ]
  for (const options of cases) {
    res = await send(handler, makeRequest('request', valid, options))
    assert.equal(res.status, 400, JSON.stringify(Object.keys(options)))
    assert.deepEqual(JSON.parse(res.body), { error: 'invalid-recovery-request' })
    assert.equal(res.headers['cache-control'], 'no-store')
  }
  assert.equal(calls.length, 0)
  for (const action of ['approve', 'deliver', 'confirm', 'cancel']) {
    for (const body of [
      {}, { handle: '' }, { handle: 'bad handle' }, { handle: 'a'.repeat(129) },
      { handle: 7 }, { handle: H1, extra: true }, [H1], null,
    ]) {
      res = await send(handler, makeRequest(action, body))
      assert.equal(res.status, 400, action)
    }
  }
  assert.equal(calls.length, 0)
  res = await send(handler, makeRequest('approve', { handle: 'a'.repeat(128) }))
  assert.equal(res.status, 200)
})

test('login accepts only an empty object and adds no credentials or redirects', async () => {
  const { recovery, calls } = recoveryWith()
  const seen = []
  const handler = createRecoveryHandler({
    recovery, origin: ORIGIN,
    async loginFresh(req, res) {
      seen.push([req, res])
      return { token: SECRET, redirect: 'https://evil.invalid/' }
    },
  })
  const req = makeRequest('login', {})
  const res = await send(handler, req)
  assert.equal(res.handled, true)
  assert.equal(res.status, 204)
  assert.equal(res.body, '')
  assert.equal(res.headers.location, undefined)
  assert.equal(res.headers['set-cookie'], undefined)
  assert.equal(res.headers['cache-control'], 'no-store')
  assert.equal(res.headers['x-content-type-options'], 'nosniff')
  assert.equal(seen.length, 1)
  assert.strictEqual(seen[0][0], req)
  assert.strictEqual(seen[0][1], res)
  for (const body of [{ redirect: 'https://evil.invalid' }, { next: '/' }, [], null, 'x']) {
    const rejected = await send(handler, makeRequest('login', body))
    assert.equal(rejected.status, 400)
  }
  assert.equal(seen.length, 1)
  const writing = createRecoveryHandler({
    recovery, origin: ORIGIN,
    async loginFresh(_request, out) {
      out.setHeader('Set-Cookie', '__Host-rete-flow=' + 'f'.repeat(43))
      out.writeHead(302, { Location: 'https://issuer.invalid/authorize?state=s' })
      out.end()
    },
  })
  const redirected = await send(writing, makeRequest('login', {}))
  assert.equal(redirected.status, 302)
  assert.equal(redirected.headers.location, 'https://issuer.invalid/authorize?state=s')
  assert.equal(redirected.headers['set-cookie'], '__Host-rete-flow=' + 'f'.repeat(43))
  assert.equal(redirected.body, '')
  const failing = createRecoveryHandler({
    recovery, origin: ORIGIN,
    async loginFresh() { throw Object.assign(new Error(SECRET), { status: 400, code: SECRET }) },
  })
  const failed = await send(failing, makeRequest('login', {}))
  assert.equal(failed.status, 503)
  assert.deepEqual(JSON.parse(failed.body), { error: 'recovery-unavailable' })
  assert.equal(failed.body.includes(SECRET), false)
  const partial = createRecoveryHandler({
    recovery, origin: ORIGIN,
    async loginFresh(_request, out) {
      out.writeHead(302, { Location: 'https://issuer.invalid/' })
      out.end()
      throw new Error(SECRET)
    },
  })
  const partialRes = await send(partial, makeRequest('login', {}))
  assert.equal(partialRes.status, 302)
  assert.equal(partialRes.body.includes(SECRET), false)
  assert.equal(calls.length, 0)
})

test('whitelists response keys and rejects malformed recovery results', async () => {
  const cases = [
    ['request', validRequest, { handle: H1, requestedAt: NOW, expiresAt: NOW + 600_000, advisory: true, secret: SECRET },
      { handle: H1, requestedAt: NOW, expiresAt: NOW + 600_000 }],
    ['approve', { handle: H1 }, { handle: H2, approvedAt: NOW, expiresAt: NOW + 1, reason: SECRET },
      { handle: H2, approvedAt: NOW, expiresAt: NOW + 1 }],
    ['deliver', { handle: H2 }, { handle: H2, expiresAt: NOW + 1, credential: SECRET },
      { handle: H2, expiresAt: NOW + 1 }],
    ['deliver', { handle: H2 }, undefined, {}],
    ['confirm', { handle: H2 }, { confirmed: true, credential: SECRET }, { confirmed: true }],
    ['confirm', { handle: H2 }, true, { confirmed: true }],
    ['confirm', { handle: H2 }, undefined, { confirmed: true }],
    ['cancel', { handle: H2 }, { handle: H2, secret: SECRET }, { handle: H2 }],
    ['cancel', { handle: H2 }, undefined, {}],
  ]
  for (const [action, body, output, expected] of cases) {
    const { recovery } = recoveryWith({ [action]: () => output })
    const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
    const res = await send(handler, makeRequest(action, body))
    assert.equal(res.status, 200, action)
    assert.deepEqual(JSON.parse(res.body), expected)
    assert.equal(res.body.includes(SECRET), false)
  }
  const malformed = [
    ['request', { handle: H1, requestedAt: NOW }],
    ['request', { handle: H1, requestedAt: NOW, expiresAt: NOW + 1, confirmed: 'yes' }],
    ['request', { handle: 'bad handle', requestedAt: NOW, expiresAt: NOW + 1 }],
    ['request', null], ['approve', undefined],
    ['approve', { handle: H2, approvedAt: 0, expiresAt: NOW + 1 }],
    ['deliver', { handle: H2, expiresAt: NOW + 1.5 }], ['deliver', null],
    ['confirm', { confirmed: 'yes' }], ['cancel', 'done'], ['cancel', null],
  ]
  for (const [action, output] of malformed) {
    const { recovery } = recoveryWith({ [action]: () => output })
    const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
    const body = action === 'request' ? validRequest : { handle: H2 }
    const res = await send(handler, makeRequest(action, body))
    assert.equal(res.status, 503, action)
    assert.deepEqual(JSON.parse(res.body), { error: 'recovery-unavailable' })
  }
  const hostile = Object.defineProperty({}, 'handle', {
    enumerable: true, get() { throw new Error(SECRET) },
  })
  const { recovery } = recoveryWith({ request: () => hostile })
  const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
  const res = await send(handler, makeRequest('request', validRequest))
  assert.equal(res.status, 503)
  assert.equal(res.body.includes(SECRET), false)
})

test('maps upstream failures to fixed statuses without leaking details', async () => {
  const expected = {
    400: 'invalid-recovery-request', 401: 'organization-login-required',
    403: 'recovery-denied', 409: 'recovery-conflict', 410: 'recovery-expired',
    413: 'recovery-request-too-large', 415: 'unsupported-recovery-media-type',
    503: 'recovery-unavailable',
  }
  for (const [status, code] of Object.entries(expected)) {
    for (const asynchronous of [false, true]) {
      const failure = () => {
        throw Object.assign(new Error(SECRET), { status: Number(status), code: SECRET })
      }
      const { recovery } = recoveryWith({ request: asynchronous ? async () => failure() : failure })
      const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
      const res = await send(handler, makeRequest('request', validRequest))
      assert.equal(res.status, Number(status))
      assert.deepEqual(JSON.parse(res.body), { error: code })
      assert.equal(res.body.includes(SECRET), false)
      assert.equal(res.headers.connection, 'close')
    }
  }
  for (const status of [200, 404, 405, 418, 500, '403', NaN, undefined]) {
    const error = status === undefined ? new Error(SECRET) : Object.assign(new Error(SECRET), { status })
    const { recovery } = recoveryWith({ deliver: () => { throw error } })
    const handler = createRecoveryHandler({ recovery, origin: ORIGIN, loginFresh: unusedLogin })
    const res = await send(handler, makeRequest('deliver', { handle: H2 }))
    assert.equal(res.status, 503)
    assert.deepEqual(JSON.parse(res.body), { error: 'recovery-unavailable' })
    assert.equal(res.body.includes(SECRET), false)
  }
})
