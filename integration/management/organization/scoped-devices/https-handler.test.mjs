import assert from 'node:assert/strict'
import { IncomingMessage } from 'node:http'
import { PassThrough } from 'node:stream'
import test from 'node:test'
import { serveDevices, serveTeam } from '../teams/https-handler.mjs'
import { createScopedDeviceEndpoint } from './endpoint.mjs'

const origin = 'https://127.0.0.1:18443'
const path = '/synthetic/organization/devices'
const list = { action: 'list', query: '' }
const json = JSON.stringify(list)

function request(body = json, overrides = {}) {
  const bytes = Buffer.from(body)
  const req = new IncomingMessage(Object.assign(new PassThrough(), { encrypted: true }))
  req.method = 'POST'
  req.url = path
  req.complete = true
  req.headers = {
    host: '127.0.0.1:18443', origin, referer: origin + '/',
    'sec-fetch-site': 'same-origin', 'sec-fetch-mode': 'cors', 'sec-fetch-dest': 'empty',
    'content-type': 'application/json', 'content-length': String(bytes.length),
    'x-rete-device-action': 'review', ...overrides,
  }
  req.rawHeaders = Object.entries(req.headers).flat()
  req.headersDistinct = Object.fromEntries(Object.entries(req.headers).map(([key, value]) => [key, [value]]))
  req.push(bytes)
  req.push(null)
  return req
}

async function send(req, endpoint, handler = serveDevices) {
  const result = {}
  await handler(req, {
    setHeader(name, value) { assert.deepEqual([name, value], ['Connection', 'close']) },
    writeHead(status, headers) {
      result.status = status
      assert.equal(headers['Content-Type'], 'application/json')
      assert.equal(headers['Cache-Control'], 'no-store')
      assert.equal(headers['X-Content-Type-Options'], 'nosniff')
      return this
    },
    end(body) { result.body = JSON.parse(body) },
  }, origin, endpoint)
  return result
}

async function rejected(req, status = 400, error = 'invalid-device-command', handler = serveDevices) {
  let called = false
  const result = await send(req, () => { called = true }, handler)
  assert.equal(called, false)
  assert.deepEqual(result, { status, body: { error } })
}

const utf8List = { action: 'list', query: '"action": \\ caf\u00e9' }

function paddedCommand(command, size) {
  const encoded = JSON.stringify(command)
  return encoded + ' '.repeat(size - Buffer.byteLength(encoded))
}

test('dispatches the original encrypted IncomingMessage and parsed command', async () => {
  for (const command of [list, utf8List,
    { action: 'detail', id: 'alpha' }, { action: 'export' }]) {
    const payload = paddedCommand(command, 4096)
    assert.equal(Buffer.byteLength(payload), 4096)
    const req = request(payload)
    const body = { rows: [], canExport: true }
    assert.deepEqual(await send(req, (incoming, input) => {
      assert.strictEqual(incoming, req)
      assert.equal(incoming.socket.encrypted, true)
      assert.deepEqual(input, command)
      return { status: 200, body }
    }), { status: 200, body })
  }
})

test('rejects a 4097-byte UTF-8 command before dispatch', async () => {
  const payload = paddedCommand(utf8List, 4097)
  assert.equal(Buffer.byteLength(payload), 4097)
  await rejected(request(payload))
})

test('rejects noncanonical routes, methods, origin and cross-mode headers', async () => {
  for (const url of [path + '?id=alpha', path + '/', path + '/alpha', origin + path,
    '/synthetic/organization/%64evices', '/synthetic/organization/teams']) {
    await rejected(Object.assign(request(), { url }))
  }
  for (const method of ['GET', 'HEAD', 'OPTIONS']) await rejected(Object.assign(request(), { method }))
  for (const headers of [{ host: '127.0.0.1:18444' }, { origin: 'null' }, { referer: origin + '.invalid/' },
    { 'sec-fetch-site': 'same-site' }, { 'sec-fetch-mode': 'navigate' }, { 'sec-fetch-dest': 'document' },
    { 'x-rete-device-action': 'change' }]) {
    await rejected(request(json, headers), 403, 'device-forbidden')
  }
  const cleartext = request()
  cleartext.socket.encrypted = false
  await rejected(cleartext, 403, 'device-forbidden')
  await rejected(request(json, { 'x-rete-team-action': 'change' }))
  const team = Object.assign(request(json, { 'x-rete-team-action': 'change' }), {
    url: '/synthetic/organization/teams',
  })
  await rejected(team, 400, 'invalid-team-request', serveTeam)
})

test('rejects ambiguous headers, framing, UTF-8 and duplicate decoded keys before dispatch', async () => {
  for (const name of ['Host', 'Content-Length', 'Content-Type', 'X-Rete-Device-Action']) {
    const req = request()
    req.rawHeaders.push(name, req.headers[name.toLowerCase()])
    await rejected(req)
  }
  for (const key of ['headers', 'headersDistinct']) {
    const req = request()
    req[key].host = '127.0.0.1:18444'
    await rejected(req)
  }
  for (const length of ['0', '02', '2, 2', '4097', String(json.length + 1), String(json.length - 1)]) {
    await rejected(request(json, { 'content-length': length }))
  }
  for (const headers of [{ 'content-type': 'application/json; charset=utf-8' },
    { 'transfer-encoding': 'chunked' }, { 'content-encoding': 'gzip' }, { trailer: 'cookie' },
    { 'x-rete-bootstrap': 'synthetic' }, { cookie: 'bad=value' }]) await rejected(request(json, headers))
  await rejected(Object.assign(request(), { complete: false }))
  await rejected(Object.assign(request(), { rawTrailers: ['Cookie', 'synthetic'] }))
  const invalidUtf8 = Buffer.concat([Buffer.from('{"action":"list","query":"'),
    Buffer.from([0xc0, 0xaf]), Buffer.from('"}')])
  for (const body of [invalidUtf8, '\ufeff' + json, json + '{}', 'null',
    '{"action":"list","query":"a","query":"b"}',
    '{"action":"list","qu\\u0065ry":"a","query":"b"}',
    '{"action":{},"action":"export"}', '{"action":"export","id":"alpha"}']) {
    await rejected(request(body))
  }
})

test('uses endpoint status and generic body for hidden and missing IDs', async () => {
  for (const id of ['hidden', 'missing']) {
    const result = await send(request(JSON.stringify({ action: 'detail', id })), () => ({
      status: 404, body: { error: 'device-not-found', id },
    }))
    assert.deepEqual(result, { status: 404, body: { error: 'device-not-found' } })
  }
})

test('accepts 200 rows and fails closed above the projection limit', async () => {
  const rows = Array.from({ length: 201 }, (_, index) => ({
    id: `device-${index}`, name: 'Synthetic device', siteId: 's1', groupId: 'group-1',
  }))
  let count = 200
  let closed = 0
  const endpoint = createScopedDeviceEndpoint({ orgConsole: {
    open: () => ({}), close: () => { closed++ },
    review: () => ({
      organizationId: 'synthetic-org', principalId: 'admin', scopeRevision: 'revision',
      checkedAt: 1, directorySyncedAt: 1,
      rows: [{ id: 'admin', role: 'admin', permissions: ['device.read', 'export'] }],
    }),
    list: () => rows.slice(0, count), exportRows: () => rows.slice(0, count),
  } })
  for (const command of [list, { action: 'export' }]) {
    count = 200
    const accepted = await send(request(JSON.stringify(command)), endpoint)
    assert.equal(accepted.status, 200)
    assert.deepEqual(accepted.body.rows, rows.slice(0, 200))
    count = 201
    assert.deepEqual(await send(request(JSON.stringify(command)), endpoint), {
      status: 409, body: { error: 'device-scope-stale' },
    })
  }
  assert.equal(closed, 4)
})
