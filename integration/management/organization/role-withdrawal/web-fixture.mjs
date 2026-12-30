import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { incoming } from '../oidc-fixture.mjs'

export const path = '/synthetic/organization/roles'
export const origin = 'https://127.0.0.1:19443'
export const cookie = '__Host-rete-session=' + 'A'.repeat(43)
export const command = Object.freeze({
  organizationId: 'synthetic-org',
  memberId: 'viewer',
  scopeRevision: 'a'.repeat(32),
})
export const revision = 'b'.repeat(64)
export const withdrawal = Object.freeze({ ...command, revision, permission: 'export' })

export function browserRequest(action, input, options = {}) {
  const payload = Buffer.from(typeof input === 'string' || Buffer.isBuffer(input)
    ? input
    : JSON.stringify(input))
  const headers = {
    host: new URL(origin).host,
    connection: 'keep-alive',
    'content-length': String(payload.length),
    'content-type': 'application/json',
    'x-rete-role-action': action,
    origin,
    referer: origin + '/',
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    accept: '*/*',
    cookie,
    ...options.headers,
  }
  for (const name of Object.keys(headers)) {
    if (headers[name] === undefined) delete headers[name]
  }

  const split = Math.floor(payload.length / 2)
  const req = Readable.from([payload.subarray(0, split), payload.subarray(split)])
  Object.assign(req, incoming(options.method ?? 'POST', options.url ?? path, headers), {
    complete: options.complete ?? true,
    rawTrailers: [],
  })
  req.socket.encrypted = options.encrypted ?? true
  for (const [name, value] of options.duplicates ?? []) {
    req.rawHeaders.push(name, value)
    req.headersDistinct[name.toLowerCase()].push(value)
  }
  return req
}

export async function response(serveRole, req, endpoint) {
  const result = { headers: Object.create(null) }
  let ended = false
  const res = {
    setHeader(name, value) {
      result.headers[name.toLowerCase()] = value
    },
    writeHead(status, headers = {}) {
      assert.equal(result.status, undefined)
      result.status = status
      for (const [name, value] of Object.entries(headers)) this.setHeader(name, value)
      return this
    },
    end(payload) {
      assert.equal(ended, false)
      ended = true
      result.body = JSON.parse(payload)
      return this
    },
  }
  await serveRole(req, res, origin, endpoint)
  assert.equal(ended, true)
  assert.equal(result.headers['content-type'], 'application/json')
  assert.equal(result.headers['cache-control'], 'no-store')
  return result
}

const errors = {
  400: 'invalid-role-request',
  401: 'organization-login-required',
  403: 'role-forbidden',
  409: 'role-changed',
  503: 'role-unavailable',
}

export function assertError(result, status) {
  if (Array.isArray(status)) assert.ok(status.includes(result.status))
  else assert.equal(result.status, status)
  assert.deepEqual(result.body, { error: errors[result.status] })
}
