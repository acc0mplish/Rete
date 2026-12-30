import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import test from 'node:test'
import { incoming, origin as fixtureOrigin } from './organization/oidc-fixture.mjs'
import { command, route, setup } from './organization/teams/checks-fixture.mjs'
import { denied, snapshot } from './organization/teams/checks-wire.mjs'
import { serveTeam } from './organization/teams/https-handler.mjs'

const origin = 'https://127.0.0.1:18443'
const chrome = {
  host: '127.0.0.1:18443',
  connection: 'keep-alive',
  accept: '*/*',
  'accept-language': 'en-US,en;q=0.9',
  'accept-encoding': 'gzip, deflate, br, zstd',
  'cache-control': 'no-cache',
  pragma: 'no-cache',
  priority: 'u=1, i',
  referer: origin + '/',
  'sec-ch-ua': '"Chromium";v="131", "Not_A Brand";v="24"',
  'sec-ch-ua-mobile': '?0',
  'sec-ch-ua-platform': '"macOS"',
  'sec-fetch-site': 'same-origin',
  'sec-fetch-mode': 'cors',
  'sec-fetch-dest': 'empty',
  'user-agent': 'Mozilla/5.0 (Macintosh; Intel Mac OS X 10_15_7) AppleWebKit/537.36 Chrome/131.0.0.0 Safari/537.36',
}

function request(method, overrides = {}, chunks = []) {
  const fields = {
    ...chrome,
    'x-rete-team-action': method === 'GET' ? 'read' : 'change',
    ...overrides,
  }
  for (const name of Object.keys(fields)) {
    if (fields[name] === undefined) delete fields[name]
  }
  const req = Object.assign(Readable.from(chunks), incoming(method, route, fields))
  if (req.rawHeaders[0] === 'host') req.rawHeaders[0] = 'Host'
  return req
}

function post(chunks, overrides = {}) {
  return request('POST', {
    origin,
    'content-type': 'application/json',
    'content-length': String(chunks.reduce((length, chunk) => length + chunk.length, 0)),
    ...overrides,
  }, chunks)
}

async function send(req, endpoint, expectedOrigin = origin) {
  let result
  await serveTeam(req, {
    writeHead(status, fields) {
      assert.equal(fields['Content-Type'], 'application/json')
      assert.equal(fields['Cache-Control'], 'no-store')
      assert.equal(fields['X-Content-Type-Options'], 'nosniff')
      result = { status }
      return this
    },
    end(body) { result.body = JSON.parse(body) },
  }, expectedOrigin, endpoint)
  return result
}

async function rejects(req, status = 400, expectedOrigin = origin) {
  let calls = 0
  const result = await send(req, () => { calls++ }, expectedOrigin)
  assert.equal(calls, 0)
  assert.equal(denied(result, status), status === 400 ? 'invalid-team-request' : 'team-forbidden')
}

test('Chrome GET and POST use the original authenticated team endpoint', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const wrapped = (req, body) => {
    assert.equal(req.headers.origin, fixtureOrigin)
    assert.equal(req.headers.host, new URL(fixtureOrigin).host)
    assert.equal(Object.hasOwn(req.headers, 'sec-fetch-site'), false)
    return fixture.endpoint(req, body)
  }
  denied(await send(request('GET'), wrapped), 401)
  const before = snapshot(await send(request('GET', { cookie }), wrapped), fixture.clock())
  const alias = 'Caf\u00e9'
  const body = Buffer.from(JSON.stringify(command(before, 'edit', alias)))
  const split = body.indexOf(0xc3) + 1
  assert.ok(split > 0)
  const changed = await send(post([body.subarray(0, split), body.subarray(split)], { cookie }), wrapped)
  const after = snapshot(changed, fixture.clock())
  assert.equal(after.rows.find(row => row.id === 'viewer').alias, alias)
  denied(await send(post([body], { cookie }), wrapped), 409)
  fixture.revokeDirectory()
  denied(await send(request('GET', { cookie }), wrapped), 401)
})

test('requires exact HTTPS loopback host, path, origin, fetch metadata and action', async () => {
  for (const headers of [
    { host: undefined }, { host: '127.0.0.1:18444' }, { origin: 'null' },
    { origin: 'https://127.0.0.1:18444' }, { referer: 'https://foreign.invalid/' },
    { 'sec-fetch-site': undefined }, { 'sec-fetch-site': 'same-site' },
    { 'sec-fetch-mode': undefined }, { 'sec-fetch-mode': 'navigate' },
    { 'sec-fetch-dest': 'document' },
    { 'x-rete-team-action': undefined }, { 'x-rete-team-action': 'change' },
  ]) await rejects(request('GET', headers), 403)
  for (const headers of [
    { origin: undefined }, { origin: 'https://127.0.0.1:18444' },
    { 'x-rete-team-action': 'read' }, { 'sec-fetch-site': 'cross-site' },
  ]) await rejects(post([Buffer.from('{}')], headers), 403)
  await rejects(Object.assign(request('GET'), { socket: { encrypted: false } }), 403)
  await rejects(request('GET', { host: 'localhost:18443' }), 403, 'https://localhost:18443')
  await rejects(request('GET', { host: '127.0.0.1:65536' }), 403, 'https://127.0.0.1:65536')
  for (const url of [route + '?x=1', route + '/', origin + route, route + '%2f']) {
    await rejects(Object.assign(request('GET'), { url }))
  }
  await rejects(request('HEAD'))
})

test('rejects forbidden headers and malformed or ambiguous header views', async () => {
  const cookie = '__Host-rete-session=' + 'a'.repeat(43)
  for (const fields of [
    { forwarded: 'host=127.0.0.1:18443' }, { 'x-forwarded-for': '127.0.0.1' },
    { 'x-remote-user': 'admin' }, { authorization: 'Bearer synthetic' },
    { 'content-encoding': 'identity' }, { 'transfer-encoding': 'chunked' },
    { trailer: 'cookie' }, { 'x-rete-bootstrap': 'synthetic' },
    { cookie: cookie + '; ' + cookie }, { cookie: cookie + '; unrelated=1' },
    { accept: 'a'.repeat(2049) }, { accept: '*/*\u0000' },
    { connection: 'keep-alive, cookie' },
  ]) await rejects(request('GET', fields))
  for (const mutate of [
    req => req.rawHeaders.push('cOoKiE', cookie),
    req => req.rawHeaders.push('hOSt', chrome.host),
    req => req.rawHeaders.pop(),
    req => { req.headers.host = chrome.host + ' ' },
    req => { req.headersDistinct.host.push(chrome.host) },
    req => { delete req.headers.cookie },
    req => { req.headersDistinct.cookie = cookie },
    req => { req.headersDistinct = undefined },
  ]) {
    const req = request('GET', { cookie })
    mutate(req)
    await rejects(req)
  }
})

test('rejects bad framing, media type and UTF-8 before endpoint dispatch', async () => {
  const json = Buffer.from('{}')
  for (const length of [undefined, '0', '02', '-2', '2, 2', ' 2', '3', '1', '4097']) {
    await rejects(post([json], { 'content-length': length }))
  }
  await rejects(post([json], { 'content-type': 'application/json; charset=utf-8' }))
  await rejects(post([Buffer.from([0xc0, 0xaf])]))
  await rejects(post([Buffer.from('x'.repeat(4097))], { 'content-length': '4096' }))
  await rejects(post(['{}']))
  await rejects(request('GET', {}, [json]))
  await rejects(request('GET', { 'content-length': '2' }))
  await rejects(request('GET', { 'content-type': 'application/json' }))
  await rejects(Object.assign(post([json]), { complete: false }))
  await rejects(Object.assign(post([json]), { rawTrailers: ['Cookie', 'synthetic'] }))
  const exactLimit = Buffer.alloc(4096, 0x20)
  const accepted = await send(post([exactLimit]), (_req, body) => {
    assert.equal(body, exactLimit.toString())
    return { status: 200, body: {} }
  })
  assert.equal(accepted.status, 200)
})
