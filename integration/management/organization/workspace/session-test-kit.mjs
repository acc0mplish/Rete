import assert from 'node:assert/strict'
import { incoming } from '../oidc-fixture.mjs'

export const workspaceOrigin = 'https://127.0.0.1:9443'
export const sessionPath = '/synthetic/organization/session'
export const actionHeader = 'x-rete-workspace-action'
export const revisionHeader = 'x-rete-session-revision'
export const revisionPattern = /^[0-9a-f]{32}$/
export const sessionAttributes = '; Path=/; Secure; HttpOnly; SameSite=Strict'

export function launchPair(session) {
  const header = session.launchCookie()
  const [pair, ...attributes] = header.split('; ')
  assert.match(pair, /^__Secure-rete-launch=[A-Za-z0-9_-]{43}$/)
  assert.deepEqual(attributes, ['Path=' + sessionPath, 'Secure', 'HttpOnly', 'SameSite=Strict'])
  return pair
}

export function sessionRequest(action, cookie, options = {}) {
  const { headers = {}, method = 'POST', path = sessionPath, encrypted = true, duplicates = [], body } = options
  const fields = {
    host: new URL(workspaceOrigin).host,
    origin: workspaceOrigin,
    'sec-fetch-site': 'same-origin',
    'sec-fetch-mode': 'cors',
    'sec-fetch-dest': 'empty',
    [actionHeader]: action,
    cookie,
    ...headers,
  }
  const req = incoming(method, path, Object.fromEntries(
    Object.entries(fields).filter(([, value]) => value !== undefined),
  ))
  req.socket.encrypted = encrypted
  req.complete = true
  req.rawTrailers = []
  req[Symbol.asyncIterator] = async function* () {
    if (body !== undefined) yield Buffer.from(body)
  }
  for (const [name, value] of duplicates) {
    req.rawHeaders.push(name, value)
    req.headersDistinct[name.toLowerCase()].push(value)
  }
  return req
}

export async function sessionResponse(session, req) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value },
    getHeader(name) { return this.headers[name.toLowerCase()] },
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
  await session.serve(req, response)
  assert.equal(response.writableEnded, true)
  return response
}

export function assertSession(response, expectedRevision) {
  assert.equal(response.status, 200)
  assert.equal(response.headers['content-type'], 'application/json')
  assert.equal(response.headers['cache-control'], 'no-store')
  const body = JSON.parse(response.body)
  assert.equal(typeof body.scopeRevision, 'string')
  assert.match(body.scopeRevision, revisionPattern)
  assert.deepEqual(body, { scopeRevision: expectedRevision ?? body.scopeRevision })
  return body.scopeRevision
}

export function assertDenied(response, statuses, privateValues = []) {
  assert.ok(statuses.includes(response.status), 'Unexpected denial status: ' + response.status)
  assert.equal(response.headers['set-cookie'], undefined)
  const output = JSON.stringify([response.headers, response.body])
  assert.doesNotMatch(output, /scopeRevision|synthetic-org|principalId|__Host-rete-session|__Secure-rete-launch/)
  for (const value of privateValues) assert.equal(output.includes(value), false)
}
