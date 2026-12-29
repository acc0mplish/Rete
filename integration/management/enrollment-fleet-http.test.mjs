import assert from 'node:assert/strict'
import test from 'node:test'
import { approveAndProve, approver, enrollmentFixture, viewer } from './enrollment-fleet-fixture.mjs'
import { assertCode, enrollmentRoutes, expectResponse } from './enrollment-fleet.mjs'

test('issuance route still requires the original authenticated admin proof and current browser context', async t => {
  const fleet = enrollmentFixture(t, 1)
  const [entry] = fleet.entries
  const { id } = entry.asset
  const routes = enrollmentRoutes(t, fleet)
  const binding = approveAndProve(fleet.registry, entry)
  const badRequests = [
    [undefined, { cookie: '' }, 401, 'unauthenticated'],
    [viewer, {}, 403, 'forbidden'],
    [undefined, { 'x-rete-scope-revision': '0'.repeat(64) }, 403, 'forbidden'],
    [undefined, { origin: 'https://other.localhost:9443' }, 403, 'forbidden'],
    [undefined, { 'x-rete-session-revision': '0'.repeat(32) }, 409, 'stale-session'],
  ]
  for (const [member, fields, status, code] of badRequests) {
    const response = await routes.issue(id, binding, member, fields)
    expectResponse(response, status, code)
    assert.equal(response.read, false)
  }

  expectResponse(await routes.issue(id, binding, approver), 409, 'stale-enrollment-code')
  const issued = await routes.issue(id, binding)
  expectResponse(issued, 200)
  assertCode(issued.body)
  expectResponse(await routes.issue(id, binding), 409, 'stale-enrollment-code')
})

test('check route rejects wrong bindings and throttles one egress before parsing', async t => {
  const start = Date.UTC(2026, 0, 1)
  const fleet = enrollmentFixture(t, 2, { clock: start })
  const [entry, other] = fleet.entries
  const routes = enrollmentRoutes(t, fleet)
  const issued = await routes.issue(entry.asset.id, approveAndProve(fleet.registry, entry))
  expectResponse(issued, 200)
  const receipt = issued.body
  assertCode(receipt)
  const badChecks = [
    other.check(receipt),
    entry.check({ ...receipt, id: other.asset.id }),
    entry.check({ ...receipt, organizationId: 'other-org' }),
    entry.check({ ...receipt, siteId: 'other-site' }),
    entry.check({ ...receipt, revision: '0'.repeat(64) }),
  ]
  for (const body of badChecks) expectResponse(await routes.check(body), 403, 'forbidden')

  const body = entry.check(receipt)
  async function expectLimited(retryAfter) {
    const response = await routes.check(body, {
      forwarded: 'for=192.0.2.15', 'x-forwarded-for': '192.0.2.15',
    })
    expectResponse(response, 429, 'rate-limited')
    assert.equal(response.headers['Retry-After'], retryAfter)
    assert.equal(response.read, false)
  }
  await expectLimited('60')
  t.mock.timers.setTime(start + 59_999)
  await expectLimited('1')
  t.mock.timers.setTime(start + 60_000)
  const consumed = await routes.check(body)
  expectResponse(consumed, 200)
  assert.equal(consumed.body?.consumed === true && Object.keys(consumed.body).length === 1, true)
  expectResponse(await routes.check(body), 403, 'forbidden')
})

test('development code routes remain disabled by default configuration', async t => {
  const fleet = enrollmentFixture(t, 1, { enabled: false })
  const [entry] = fleet.entries
  const routes = enrollmentRoutes(t, fleet)
  const binding = approveAndProve(fleet.registry, entry)
  for (const response of [await routes.issue(entry.asset.id, binding), await routes.check({})]) {
    expectResponse(response, 404, 'not-found')
    assert.equal(response.read, false)
  }
})
