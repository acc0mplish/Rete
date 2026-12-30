import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming } from './organization/oidc-fixture.mjs'
import { serveReportControl } from './organization/report-control/web.mjs'
import { browserRequest, response } from './organization/role-withdrawal/web-fixture.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'

const path = '/synthetic/organization/report-control'
const devicesPath = '/synthetic/organization/devices'
const organizationId = 'synthetic-org'

function reportRequest(fixture, cookie, action, command) {
  const req = browserRequest(undefined, command, {
    url: path,
    headers: { cookie, 'x-rete-report-action': action },
  })
  return response(serveReportControl, req, fixture.reportEndpoint)
}

function sessionRequests(fixture, { cookie, scopeRevision }) {
  assert.match(scopeRevision, /^[0-9a-f]{32}$/)
  const binding = deviceId => ({ organizationId, deviceId, scopeRevision })
  const send = (action, command) => reportRequest(fixture, cookie, action, command)
  return {
    binding,
    send,
    inspect: deviceId => send('inspect', binding(deviceId)),
    change: (action, deviceId, revision) => send(action, { ...binding(deviceId), revision }),
    async deviceReport(deviceId) {
      const req = incoming('POST', devicesPath, { cookie })
      const result = await fixture.deviceEndpoint(req, { action: 'detail', id: deviceId })
      assert.equal(result.status, 200)
      assert.deepEqual(result.body.rows.map(row => row.id), [deviceId])
      return result.body.rows[0].report
    },
  }
}

function observation(result, binding, suspended) {
  assert.equal(result.status, 200)
  assert.deepEqual(Object.keys(result.body), [
    'organizationId', 'deviceId', 'scopeRevision', 'generation', 'suspended', 'revision',
  ])
  assert.match(result.body.revision, /^[0-9a-f]{64}$/)
  assert.deepEqual(result.body, { ...binding, generation: 1, suspended, revision: result.body.revision })
  return result.body
}

function assertDenied(result, status) {
  assert.equal(result.status, status)
  assert.deepEqual(result.body, { error: 'report-control-denied' })
}

test('signed report changes round-trip through device detail and reject stale approvals', async t => {
  const fixture = await createWorkspaceFixture(t)
  const admin = sessionRequests(fixture, await fixture.workspaceLogin())
  const alpha = admin.binding('alpha')
  const initial = observation(await admin.inspect('alpha'), alpha, false)
  const beta = observation(await admin.inspect('beta'), admin.binding('beta'), false)
  assert.notEqual(initial.revision, beta.revision)
  assert.deepEqual(await admin.deviceReport('alpha'), fixture.alphaReport)

  assertDenied(await admin.change('suspend', 'beta', initial.revision), 409)
  const unknown = initial.revision === '0'.repeat(64) ? '1'.repeat(64) : '0'.repeat(64)
  assertDenied(await admin.change('suspend', 'alpha', unknown), 409)
  assert.deepEqual((await admin.inspect('alpha')).body, initial)
  assert.deepEqual((await admin.inspect('beta')).body, beta)

  const suspended = observation(await admin.change('suspend', 'alpha', initial.revision), alpha, true)
  assert.notEqual(suspended.revision, initial.revision)
  assert.deepEqual((await admin.inspect('alpha')).body, suspended)
  assert.deepEqual(await admin.deviceReport('alpha'), {
    state: 'suspended', os: null, version: null, lastReportAt: null,
  })

  assertDenied(await admin.change('resume', 'alpha', initial.revision), 409)
  assertDenied(await admin.send('resume', {
    ...alpha, organizationId: 'other-org', revision: initial.revision,
  }), 403)
  assert.deepEqual((await admin.inspect('alpha')).body, suspended)
  const resumed = observation(await admin.change('resume', 'alpha', suspended.revision), alpha, false)
  assert.notEqual(resumed.revision, suspended.revision)
  assert.notEqual(resumed.revision, initial.revision)
  assert.deepEqual((await admin.inspect('alpha')).body, resumed)
  assert.deepEqual(await admin.deviceReport('alpha'), fixture.alphaReport)
  assert.deepEqual((await admin.inspect('beta')).body, beta)
})

test('signed requests enforce workspace login, session binding and hidden device scope', async t => {
  const fixture = await createWorkspaceFixture(t)
  const admin = sessionRequests(fixture, await fixture.workspaceLogin())
  const alpha = admin.binding('alpha')
  const initial = observation(await admin.inspect('alpha'), alpha, false)
  const write = { ...alpha, revision: initial.revision }
  const viewer = await fixture.viewerCookie()
  for (const [action, command] of [['inspect', alpha], ['suspend', write]]) {
    assertDenied(await reportRequest(fixture, undefined, action, command), 401)
    assertDenied(await reportRequest(fixture, viewer, action, command), 403)
  }

  for (const [action, fields] of [['inspect', {}], ['suspend', { revision: initial.revision }]]) {
    const missing = await admin.send(action, { ...admin.binding('missing'), ...fields })
    assertDenied(missing, 404)
    for (const id of ['unassigned-group', 'outside']) {
      assert.deepEqual(await admin.send(action, { ...admin.binding(id), ...fields }), missing)
    }
  }

  const replacementLogin = await fixture.workspaceLogin()
  const replacement = sessionRequests(fixture, replacementLogin)
  assert.notEqual(replacementLogin.scopeRevision, alpha.scopeRevision)
  assertDenied(await replacement.send('inspect', alpha), 403)
  assertDenied(await replacement.send('suspend', write), 403)
  const current = observation(await replacement.inspect('alpha'), replacement.binding('alpha'), false)
  assertDenied(await replacement.change('suspend', 'alpha', initial.revision), 409)
  assert.deepEqual((await replacement.inspect('alpha')).body, current)

  assertDenied(await replacement.send('suspend', { ...replacement.binding('alpha'), action: 'suspend' }), 400)
  assertDenied(await replacement.send('suspend', ' ' + JSON.stringify({
    ...replacement.binding('alpha'), revision: current.revision,
  })), 400)
  assert.deepEqual((await replacement.inspect('alpha')).body, current)
})

test('registry replacement and directory revocation invalidate signed approvals', async t => {
  const fixture = await createWorkspaceFixture(t)
  const admin = sessionRequests(fixture, await fixture.workspaceLogin())
  const alpha = admin.binding('alpha')
  const initial = observation(await admin.inspect('alpha'), alpha, false)

  fixture.startCollectionOutage()
  assertDenied(await admin.change('suspend', 'alpha', initial.revision), 409)
  const current = observation(await admin.inspect('alpha'), alpha, false)
  assert.notEqual(current.revision, initial.revision)
  assert.equal((await admin.deviceReport('alpha')).state, 'unavailable')
  const suspended = observation(await admin.change('suspend', 'alpha', current.revision), alpha, true)
  assert.deepEqual((await admin.inspect('alpha')).body, suspended)

  fixture.revokeDirectory()
  assertDenied(await admin.inspect('alpha'), 401)
  assertDenied(await admin.change('resume', 'alpha', suspended.revision), 401)
})
