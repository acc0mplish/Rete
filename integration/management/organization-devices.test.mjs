import assert from 'node:assert/strict'
import test from 'node:test'
import { createScopedDeviceEndpoint } from './organization/scoped-devices/endpoint.mjs'
import { deviceFixture, deviceTestFixture } from './organization/scoped-devices/fixture.mjs'
import './organization/scoped-devices/https-handler.test.mjs'

const list = (query = '') => ({ action: 'list', query })
const detail = id => ({ action: 'detail', id })
const preview = { action: 'export' }
const expected = ['alpha', 'beta'].map(id => ({ id, name: 'Shared device', siteId: 's1', groupId: 'group-1' }))
const error = (status, code) => ({ status, body: { error: code } })

function snapshot(result, rows, canExport = true) {
  assert.equal(result.status, 200)
  const { body } = result
  assert.deepEqual(Object.keys(body).sort(), [
    'canExport', 'checkedAt', 'directorySyncedAt', 'organizationId', 'principalId', 'rows', 'scopeRevision',
  ])
  assert.equal(body.organizationId, 'synthetic-org')
  assert.equal(body.principalId, 'admin')
  assert.ok(/^[0-9a-f]{32}$/.test(body.scopeRevision))
  for (const at of [body.checkedAt, body.directorySyncedAt]) {
    assert.ok(Number.isSafeInteger(at) && at <= Date.now() && Date.now() - at <= 300_000)
  }
  assert.ok(body.directorySyncedAt <= body.checkedAt)
  assert.equal(body.canExport, canExport)
  assert.deepEqual(body.rows, rows)
  return body
}

test('signed scoped list, search, detail and explicit export expose exact visible rows', async t => {
  const { request, revoke } = await deviceFixture(t)
  const first = snapshot(await request(list()), expected)
  snapshot(await request(list('  SHARED  ')), expected)
  snapshot(await request(list('ALPH')), expected.slice(0, 1))
  for (const id of ['outside', 'unassigned-group', 'unknown']) {
    snapshot(await request(list(id)), [])
    assert.deepEqual(await request(detail(id)), error(404, 'device-not-found'))
  }
  for (const row of expected) snapshot(await request(detail(row.id)), [row])
  const exported = snapshot(await request(preview), expected)
  assert.equal(exported.scopeRevision, first.scopeRevision)
  await revoke()
  for (const command of [list(), detail('alpha'), preview]) {
    assert.deepEqual(await request(command), error(401, 'organization-login-required'))
  }
})

test('rejects extra JSON fields, unsigned or cleartext requests, and other actors', async t => {
  const { request, signer, endpoint } = await deviceTestFixture(t)
  for (const command of [null, [], { action: 'list' }, list(null), list('x'.repeat(201)),
    { ...detail('alpha'), organizationId: 'other-org' }, detail('*'), { ...preview, query: '' }]) {
    assert.deepEqual(await request(command), error(400, 'invalid-device-command'))
  }
  assert.deepEqual(await request(list(), false), error(401, 'organization-login-required'))
  const forged = { headers: { 'x-organization-id': 'synthetic-org' },
    socket: { encrypted: true }, principal: { id: 'admin', role: 'admin', mfa: true } }
  assert.deepEqual(await endpoint(forged, detail('alpha')), error(401, 'organization-login-required'))
  await assert.rejects(signer('admin-subject', ['pwd']), { message: 'Synthetic device login failed' })
  for (const subject of ['viewer-subject', 'hidden-subject']) {
    const other = await signer(subject)
    for (const command of [list(), detail('alpha'), preview]) {
      assert.deepEqual(await other(command), error(403, 'device-forbidden'))
    }
  }
})

test('membership and another member’s grants do not confer device or export access', async t => {
  const noExport = await deviceTestFixture(t, ['member.read', 'device.read'])
  snapshot(await noExport.request(list()), expected, false)
  assert.deepEqual(await noExport.request(preview), error(403, 'device-forbidden'))
})

test('export permission cannot substitute for device read', async t => {
  const { request } = await deviceTestFixture(t, ['member.read', 'export'])
  for (const command of [list(), detail('alpha'), preview]) {
    assert.deepEqual(await request(command), error(403, 'device-forbidden'))
  }
})

test('old inventory cannot expose a replacement until the new generation is bound', async t => {
  const { request, replaceAlpha, refreshAlpha } = await deviceTestFixture(t)
  snapshot(await request(detail('alpha')), expected.slice(0, 1))
  replaceAlpha()
  assert.deepEqual(await request(detail('alpha')), error(404, 'device-not-found'))
  snapshot(await request(list()), expected.slice(1))
  snapshot(await request(preview), expected.slice(1))
  refreshAlpha()
  snapshot(await request(detail('alpha')), expected.slice(0, 1))
})

test('aged directory fails closed and role loss invalidates the signed binding', async t => {
  const { request, age, loseRole } = await deviceTestFixture(t)
  snapshot(await request(list()), expected)
  age(300_001)
  for (const command of [list(), detail('alpha'), preview]) {
    assert.deepEqual(await request(command), error(409, 'device-scope-stale'))
  }
  loseRole()
  assert.deepEqual(await request(list()), error(401, 'organization-login-required'))
})

test('expired signed login cannot read or export device rows', async t => {
  const { request } = await deviceFixture(t)
  const expiry = Date.now() + 30 * 60_000 + 1
  const now = t.mock.method(Date, 'now', () => expiry)
  try {
    for (const command of [list(), detail('alpha'), preview]) {
      assert.deepEqual(await request(command), error(401, 'organization-login-required'))
    }
  } finally {
    now.mock.restore()
  }
})

test('each successful command refreshes review and only preview calls exportRows', async () => {
  const calls = []
  const session = {}
  const orgConsole = {
    open() { calls.push('open'); return session },
    close() { calls.push('close') },
    review() {
      calls.push('review')
      return {
        organizationId: 'synthetic-org', principalId: 'admin', scopeRevision: 'revision',
        checkedAt: 1, directorySyncedAt: 1,
        rows: [{ id: 'admin', role: 'admin', permissions: ['device.read', 'export'] }],
      }
    },
    list() { calls.push('list'); return expected },
    detail() { calls.push('detail'); return expected[0] },
    exportRows() { calls.push('export'); return expected },
  }
  const endpoint = createScopedDeviceEndpoint({ orgConsole })
  const request = { socket: { encrypted: true } }
  for (const command of [list(), detail('alpha'), preview]) {
    assert.equal((await endpoint(request, command)).status, 200)
    assert.deepEqual(calls.splice(0), ['open', 'review', command.action, 'review', 'close'])
  }
})
