import assert from 'node:assert/strict'
import { test } from 'node:test'
import { incoming, origin } from './organization/oidc-fixture.mjs'
import { createScopedDeviceEndpoint } from './organization/scoped-devices/endpoint.mjs'
import { createWorkspaceFixture } from './organization/workspace/fixture.mjs'

const path = '/synthetic/organization/devices'
const list = { action: 'list', query: '' }
const detail = id => ({ action: 'detail', id })
const exportCommand = { action: 'export' }
const stale = { status: 409, body: { error: 'device-scope-stale' } }
const minimalRows = [
  { id: 'alpha', name: '서울 업무 PC', siteId: 's1', groupId: 'group-1' },
  { id: 'beta', name: '서울 지원 PC', siteId: 's1', groupId: 'group-1' },
]
const emptyReport = state => ({ state, os: null, version: null, lastReportAt: null })

function rows(response) {
  assert.equal(response.status, 200)
  return response.body.rows
}

function assertReports(response, alpha, beta) {
  assert.deepEqual(rows(response), [
    { ...minimalRows[0], report: alpha },
    { ...minimalRows[1], report: beta },
  ])
}

test('registered report evidence is scoped in list and detail and omitted on export', async t => {
  const fixture = await createWorkspaceFixture(t)
  const req = incoming('POST', path, { origin, cookie: await fixture.cookie() })
  const send = command => fixture.deviceEndpoint(req, command)
  const received = fixture.alphaReport
  const never = emptyReport('never-reported')
  assert.equal(received.state, 'normal')
  assert.equal(received.os, 'linux')
  assert.equal(new Date(received.lastReportAt).toISOString(), received.lastReportAt)
  const initial = await send(list)
  assertReports(initial, received, never)
  assert.ok(Date.parse(received.lastReportAt) <= initial.body.checkedAt)
  assert.deepEqual(rows(await send(detail('alpha'))), [{ ...minimalRows[0], report: received }])
  assert.deepEqual(rows(await send(detail('beta'))), [{ ...minimalRows[1], report: never }])
  assert.deepEqual(rows(await send({ action: 'list', query: 'outside' })), [])
  for (const id of ['outside', 'unassigned-group']) {
    assert.deepEqual(await send(detail(id)), { status: 404, body: { error: 'device-not-found' } })
  }
  assert.deepEqual(rows(await send(exportCommand)), minimalRows)

  fixture.revokeDirectory()
  for (const command of [list, detail('alpha'), exportCommand]) {
    assert.deepEqual(await send(command), {
      status: 401, body: { error: 'organization-login-required' },
    })
  }
})

test('outage clears report values and suspension takes precedence', async t => {
  const fixture = await createWorkspaceFixture(t)
  const req = incoming('POST', path, { origin, cookie: await fixture.cookie() })
  const send = command => fixture.deviceEndpoint(req, command)
  const suspended = emptyReport('suspended')
  const unavailable = emptyReport('unavailable')

  fixture.startCollectionOutage()
  assertReports(await send(list), unavailable, unavailable)
  assert.deepEqual(rows(await send(detail('alpha'))), [{ ...minimalRows[0], report: unavailable }])
  fixture.suspendAlpha()
  assertReports(await send(list), suspended, unavailable)
  assert.deepEqual(rows(await send(detail('alpha'))), [{ ...minimalRows[0], report: suspended }])
  assert.deepEqual(rows(await send(exportCommand)), minimalRows)
})

const checkedAt = Date.parse('2026-12-30T00:00:00.000Z')
const normal = { state: 'normal', os: 'linux', version: '1.2.3', lastReportAt: new Date(checkedAt).toISOString() }

function endpointFixture(read, { includeReport, scopeChanges = false } = {}) {
  const session = {}
  let reviews = 0
  const orgConsole = {
    open: () => session,
    close(actual) { assert.equal(actual, session) },
    review(actual) {
      assert.equal(actual, session)
      return {
        organizationId: 'synthetic-org', principalId: 'admin',
        scopeRevision: ++reviews > 1 && scopeChanges ? 'changed' : 'initial',
        checkedAt, directorySyncedAt: checkedAt,
        rows: [{ id: 'admin', role: 'admin', permissions: ['device.read', 'export'] }],
      }
    },
    list: () => [minimalRows[0]],
    detail: () => minimalRows[0],
    reportedList(actual, query) {
      assert.equal(actual, session)
      assert.equal(query, list.query)
      return [read()]
    },
    reportedDetail(actual, id) {
      assert.equal(actual, session)
      assert.equal(id, 'alpha')
      return read()
    },
    exportRows: () => [minimalRows[0]],
  }
  const endpoint = createScopedDeviceEndpoint(includeReport === undefined ? { orgConsole } : { orgConsole, includeReport })
  return command => endpoint(incoming('POST', path, { origin }), command)
}

test('report projection keeps valid states, exact SemVer and the inclusive time boundary', async () => {
  const reports = [
    normal,
    {
      ...normal, state: 'delayed', os: 'windows', version: '1.2.3-rc.1+build',
      lastReportAt: new Date(checkedAt - 180_001).toISOString(),
    },
    {
      ...normal, state: 'long-unreported', os: 'macos', version: '1.2.3+' + 'a'.repeat(122),
      lastReportAt: new Date(checkedAt - 900_001).toISOString(),
    },
  ]
  for (const report of reports) {
    const row = { ...minimalRows[0], report }
    const send = endpointFixture(() => row, { includeReport: true })
    for (const command of [list, detail('alpha')]) {
      const [actual] = rows(await send(command))
      assert.deepEqual(actual, row)
      assert.deepEqual(Reflect.ownKeys(actual.report).sort(), ['lastReportAt', 'os', 'state', 'version'])
      for (const descriptor of Object.values(Object.getOwnPropertyDescriptors(actual.report))) {
        assert.equal(descriptor.enumerable, true)
        assert.ok(Object.hasOwn(descriptor, 'value'))
      }
    }
  }
})

test('malformed report values and private extra fields fail closed', async () => {
  const reports = [
    { ...normal, state: 'online' },
    { ...normal, os: 'unknown' },
    { ...normal, os: null },
    { ...normal, version: 'v1.2.3' },
    { ...normal, version: '1.2.3-01' },
    { ...normal, version: '1.2.3+' + 'a'.repeat(123) },
    { ...normal, lastReportAt: '2026-12-30T00:00:00Z' },
    { ...normal, lastReportAt: '2026-12-30T00:00:00.000+00:00' },
    { ...normal, lastReportAt: new Date(checkedAt + 1).toISOString() },
    { ...normal, lastReportAt: null },
    { ...normal, fingerprint: 'private' },
    { ...normal, [Symbol('private')]: true },
    Object.defineProperty({ ...normal }, 'os', { enumerable: false }),
    Object.defineProperty({ ...normal }, 'os', { get: () => 'linux' }),
    ...['never-reported', 'suspended', 'unavailable'].map(state => ({ ...normal, state })),
  ]
  const invalidRows = [
    ...reports.map(report => ({ ...minimalRows[0], report })),
    { ...minimalRows[0], report: normal, fingerprint: 'private' },
  ]
  for (const row of invalidRows) {
    const send = endpointFixture(() => row, { includeReport: true })
    assert.deepEqual(await send(list), stale)
    assert.deepEqual(await send(detail('alpha')), stale)
  }
})

test('legacy reads stay minimal and a changed authorization binding drops report results', async () => {
  const legacy = endpointFixture(() => assert.fail('Legacy reads must not call report methods'))
  for (const command of [list, detail('alpha'), exportCommand]) {
    assert.deepEqual(rows(await legacy(command)), [minimalRows[0]])
  }
  for (const command of [list, detail('alpha')]) {
    const send = endpointFixture(() => ({ ...minimalRows[0], report: normal }), {
      includeReport: true, scopeChanges: true,
    })
    assert.deepEqual(await send(command), stale)
  }
})
