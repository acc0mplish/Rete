import assert from 'node:assert/strict'
import test from 'node:test'
import { incoming, origin } from './organization/oidc-fixture.mjs'
import { command, headers, route, setup } from './organization/teams/checks-fixture.mjs'
import { denied, noLeaks, snapshot } from './organization/teams/checks-wire.mjs'
import './organization/teams/checks-receipt.mjs'
import './organization/teams/timing.test.mjs'

const alias = 'Private synthetic alias'
const viewer = value => value.rows.find(row => row.id === 'viewer')

test('signed claims and cookies gate access independently of team permissions', async t => {
  const fixture = await setup(t)
  const passwordOnly = await fixture.signed(['pwd'])
  assert.equal(passwordOnly.status, 403)
  assert.equal(passwordOnly.issuedCookie, false)
  denied(await fixture.read(undefined), 401)
  denied(await fixture.read(await fixture.cookie('viewer-subject')), 403)
  const value = snapshot(await fixture.read(await fixture.cookie()), fixture.clock())
  assert.equal(value.principalId, 'admin')
  assert.equal(value.organizationId, 'synthetic-org')
})

for (const [grants, canAssign, canEdit] of [
  [[], false, false],
  [['member.assign'], true, false],
  [['member.edit'], false, true],
  [['member.assign', 'member.edit'], true, true],
]) {
  test(`team grants without device access (${grants.join(', ') || 'read only'})`, async t => {
    const fixture = await setup(t, grants)
    const cookie = await fixture.cookie()
    const before = fixture.directory.list()
    const session = await fixture.orgConsole.open(incoming('GET', route, { origin, cookie }))
    try {
      await assert.rejects(fixture.orgConsole.list(session), { status: 403 })
      await assert.rejects(fixture.orgConsole.exportRows(session), { status: 403 })
    } finally {
      await fixture.orgConsole.close(session)
    }

    let value = snapshot(await fixture.read(cookie), fixture.clock())
    assert.equal(value.canAssign, canAssign)
    assert.equal(value.canEdit, canEdit)
    for (const [action, input, field, allowed] of [
      ['assign', 'inside', 'teamId', canAssign],
      ['edit', alias, 'alias', canEdit],
      ['assign', null, 'teamId', canAssign],
      ['edit', null, 'alias', canEdit],
    ]) {
      const result = await fixture.change(cookie, command(value, action, input))
      if (allowed) {
        const updated = snapshot(result, fixture.clock())
        assert.notEqual(updated.version, value.version)
        assert.equal(viewer(updated)[field] === input, true)
        value = updated
      } else {
        denied(result, 403, [alias])
        assert.equal(JSON.stringify(snapshot(await fixture.read(cookie), fixture.clock())) === JSON.stringify(value), true)
      }
    }
    assert.deepEqual(fixture.directory.list(), before)
    assert.equal(fixture.inventoryReads(), 0)
  })
}

test('private catalog and filtered review expose only mutable in-scope targets', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const value = snapshot(await fixture.read(cookie), fixture.clock())
  assert.deepEqual(value.rows.map(row => row.id), ['viewer'])
  assert.deepEqual(value.teams.map(team => team.id).sort(), ['inside', 'second'])
  assert.deepEqual([...viewer(value).eligibleTeamIds].sort(), ['inside', 'second'])
  for (const [member, team] of [
    ['admin', 'inside'], ['other-admin', 'inside'], ['hidden', 'inside'],
    ['missing', 'inside'], ['viewer', 'outside'], ['viewer', 'other-group'],
  ]) {
    denied(await fixture.change(cookie, command(value, 'assign', team, member)), 403)
  }
  for (const identity of [{ organizationId: 'other-org' }, { principalId: 'other-admin' }]) {
    denied(await fixture.change(cookie, { ...command(value, 'edit', alias), ...identity }), 403, [alias])
  }
  assert.deepEqual(snapshot(await fixture.read(cookie), fixture.clock()), value)
})

test('concurrent version reuse commits once and leaves a redacted audit', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const value = snapshot(await fixture.read(cookie), fixture.clock())
  const change = command(value, 'edit', alias)
  const initialAuditLength = fixture.roster.audit().length
  const results = await Promise.all([fixture.change(cookie, change), fixture.change(cookie, change)])
  assert.deepEqual(results.map(result => result.status).sort(), [200, 409])
  const winner = snapshot(results.find(result => result.status === 200), fixture.clock())
  denied(results.find(result => result.status === 409), 409, [alias, cookie.split('=')[1]])
  assert.notEqual(winner.version, value.version)
  assert.equal(viewer(winner).alias === alias, true)
  denied(await fixture.change(cookie, change), 409, [alias])
  const current = snapshot(await fixture.read(cookie), fixture.clock())
  assert.equal(JSON.stringify(current) === JSON.stringify(winner), true)
  const audit = fixture.roster.audit()
  assert.ok(Array.isArray(audit))
  assert.deepEqual(audit.slice(initialAuditLength).map(({ action, status }) => [action, status]), [
    ['edit', 200], ['edit', 409], ['edit', 409],
  ])
  noLeaks(audit, [alias, cookie.split('=')[1], value.scopeRevision])
})

test('directory revocation and replacement login reject the previous scope', async t => {
  const fixture = await setup(t)
  const oldCookie = await fixture.cookie()
  const before = snapshot(await fixture.read(oldCookie), fixture.clock())
  const change = command(before, 'assign', 'inside')
  fixture.revokeDirectory()
  denied(await fixture.read(oldCookie), 401)
  denied(await fixture.change(oldCookie, change), 401)
  fixture.restoreDirectory()
  const freshCookie = await fixture.cookie()
  const fresh = snapshot(await fixture.read(freshCookie), fixture.clock())
  assert.notEqual(fresh.scopeRevision, before.scopeRevision)
  denied(await fixture.change(oldCookie, change), 401)
  denied(await fixture.change(freshCookie, change), 409)
  const current = snapshot(await fixture.read(freshCookie), fixture.clock())
  assert.equal(viewer(current).teamId, null)
})

test('directory age boundary permits 300000 ms and rejects 300001 ms', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  fixture.age(300_000)
  const value = snapshot(await fixture.read(cookie), fixture.clock())
  fixture.age(300_001)
  denied(await fixture.read(cookie), 409)
  denied(await fixture.change(cookie, command(value, 'edit', alias)), 409, [alias])
})

test('malformed transport and exact command shape fail with fixed errors', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const value = snapshot(await fixture.read(cookie), fixture.clock())
  const edit = command(value, 'edit', alias)
  const valid = JSON.stringify(edit)
  const post = incoming('POST', route, { ...headers, cookie })
  const get = incoming('GET', route, { origin, cookie })
  for (const req of [
    { ...post, method: 'PUT' },
    { ...post, url: route + '?anything=1' },
    incoming('POST', route, { ...headers, cookie, 'content-type': 'text/plain' }),
  ]) denied(await fixture.endpoint(req, valid), 400, [alias])
  denied(await fixture.endpoint(incoming('GET', route, { origin: [origin, origin], cookie })), 400)
  for (const req of [
    { ...post, socket: { encrypted: false } },
    incoming('GET', route, { cookie }),
    incoming('POST', route, { ...headers, cookie, 'x-rete-team-action': 'invalid' }),
    incoming('POST', route, { ...headers, origin: 'https://foreign.invalid', cookie }),
  ]) denied(await fixture.endpoint(req, req.method === 'POST' ? valid : ''), 403, [alias])
  const error = denied(await fixture.endpoint(post, '{'), 400)
  for (const body of [
    '', null, {}, 'null', '[]', valid.slice(0, -1) + ',"action":"edit"}',
    ...[
      { ...edit, action: 'role.manage' }, { ...edit, teamId: null },
      { ...edit, memberId: 'bad/id' }, { ...edit, version: '' },
      { ...edit, alias: 5 }, { ...edit, alias: '   ' },
      { ...edit, alias: 'a\u0000b' }, { ...edit, alias: 'a\u0085b' },
      { ...edit, alias: 'a\u202eb' }, { ...edit, alias: 'a\u200bb' },
      { ...edit, alias: 'a\nb' }, { ...edit, alias: '😀'.repeat(61) },
    ].map(value => JSON.stringify(value)),
  ]) assert.equal(denied(await fixture.endpoint(post, body), 400, [alias]), error)
  denied(await fixture.endpoint(get, valid), 400, [alias])
  assert.deepEqual(snapshot(await fixture.read(cookie), fixture.clock()), value)
})
