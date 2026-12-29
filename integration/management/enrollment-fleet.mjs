import assert from 'node:assert/strict'
import { Readable } from 'node:stream'
import { createEnrollmentCodeLimiter, enrollmentCodeRoutes } from './server/enrollment-code.mjs'
import { fail, headers, rejectRequest, RequestError } from './server/http.mjs'
import { authorizedMember } from './server/trust-rollout-route.mjs'
import { operator, approver, viewer } from './enrollment-fleet-fixture.mjs'

const origin = 'https://console.localhost:9443'
const checkPath = '/api/development/v1/enrollment-code-check'
const registryErrorCodes = new Map([
  [400, 'invalid-enrollment-code'],
  [401, 'unauthenticated'],
  [403, 'forbidden'],
  [404, 'not-found'],
  [409, 'stale-enrollment-code'],
])
const sessions = new Map([operator, approver, viewer].map((member, index) => [
  'fixture=' + member.id, { member, revision: String(index + 1).repeat(32) },
]))
const auth = {
  member: req => sessions.get(req.headers.cookie)?.member,
  sessionRevision: req => sessions.get(req.headers.cookie)?.revision,
}

export function enrollmentRoutes(t, { db, registry }) {
  const limiter = createEnrollmentCodeLimiter(db, () => Date.now())
  t.after(limiter.close)
  const routes = enrollmentCodeRoutes(registry, origin, limiter,
    req => authorizedMember(auth, registry, req, true), auth)

  async function post(url, body, fields) {
    const requestHeaders = { 'content-type': 'application/json', ...fields }
    let read = false
    const request = Object.assign(Readable.from((function* () {
      read = true
      yield Buffer.from(JSON.stringify(body))
    })()), {
      url, method: 'POST', headers: requestHeaders,
      headersDistinct: Object.fromEntries(Object.entries(requestHeaders).map(([name, value]) => [name, [value]])),
      socket: { remoteAddress: '127.0.0.1' },
    })
    const result = { headers: {} }
    const response = {
      setHeader: (name, value) => { result.headers[name] = value },
      writeHead: status => { result.status = status },
      end: payload => { result.body = JSON.parse(payload) },
    }
    headers(response)
    try {
      await routes(url)(request, response)
    } catch (error) {
      if (error instanceof RequestError) {
        rejectRequest(response, error.status, error.code)
      } else {
        const status = error?.status
        const code = registryErrorCodes.get(status)
        if (!code || ((status === 400 || status === 409) && error.code !== code)) {
          throw new Error('Enrollment handler failed')
        }
        fail(response, status, code)
      }
    }
    return { ...result, read }
  }

  return {
    issue(id, body, member = operator, overrides = {}) {
      const cookie = 'fixture=' + member.id
      return post('/api/management/enrollment-codes/' + id, body, {
        cookie, origin, 'x-rete-session-revision': sessions.get(cookie).revision,
        'x-rete-scope-revision': registry.me(member).scopeRevision, ...overrides,
      })
    },
    check: (body, fields) => post(checkPath, body, fields),
  }
}

export function expectResponse(response, status, code) {
  assert.equal(response.status, status)
  assert.equal(response.headers['Cache-Control'], 'no-store')
  if (code) assert.equal(response.body?.code === code, true, 'Expected fixed response code')
}

export function assertCode(receipt, distinctCodes = new Set()) {
  assert.equal(/^[a-f0-9]{32}$/.test(receipt?.code), true, 'Expected a 16-byte code')
  assert.equal(Date.parse(receipt.expiresAt) - Date.parse(receipt.issuedAt), 600_000)
  assert.equal(distinctCodes.has(receipt.code), false, 'Expected a new code')
  distinctCodes.add(receipt.code)
}
