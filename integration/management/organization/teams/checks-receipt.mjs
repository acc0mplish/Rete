import assert from 'node:assert/strict'
import test from 'node:test'
import { readTeamSnapshot } from '../../../../client/management/organizationTeam/model.ts'
import { incoming, origin } from '../oidc-fixture.mjs'
import { command, route, setup } from './checks-fixture.mjs'
import { denied, noLeaks, snapshot } from './checks-wire.mjs'
import { createTeamReceipt } from './receipt.mjs'

test('signed team receipt survives JSON transport and client validation', async t => {
  const receipt = JSON.parse(JSON.stringify(await createTeamReceipt(t)))
  noLeaks(receipt)
  assert.deepEqual(Object.keys(receipt).sort(), ['assign', 'deniedStatus', 'edit', 'read'])
  assert.equal(receipt.deniedStatus, 403)
  const session = {
    organization: { id: 'synthetic-org' },
    principal: { id: 'admin', role: 'admin' },
    permissions: { organization: true },
    scopeRevision: receipt.read.scopeRevision,
  }
  for (const [body, teamId, alias] of [
    [receipt.read, null, null],
    [receipt.assign, 'inside', null],
    [receipt.edit, 'inside', 'Sample alias'],
  ]) {
    snapshot({ status: 200, body }, body.checkedAt)
    const parsed = readTeamSnapshot(body, session, body.checkedAt)
    assert.ok(parsed)
    assert.deepEqual(parsed.rows, [{
      id: 'viewer', label: 'viewer', teamId, alias, eligibleTeamIds: ['inside', 'second'],
    }])
    assert.deepEqual(parsed, body)
  }
})

test('scoped viewer without an eligible team cannot be edited, assigned or unassigned', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const session = await fixture.orgConsole.open(incoming('GET', route, { origin, cookie }))
  try {
    const review = await fixture.orgConsole.review(session)
    assert.ok(review.rows.some(row => row.id === 'unmatched' && row.role === 'viewer'))
  } finally {
    await fixture.orgConsole.close(session)
  }
  const before = snapshot(await fixture.read(cookie), fixture.clock())
  assert.deepEqual(before.rows.map(row => row.id), ['viewer'])
  const alias = 'Private unmatched alias'
  for (const [action, input] of [['assign', 'inside'], ['assign', null], ['edit', alias], ['edit', null]]) {
    denied(await fixture.change(cookie, command(before, action, input, 'unmatched')), 403, [alias])
  }
  const audit = fixture.roster.audit()
  noLeaks(audit, [alias, 'unmatched', cookie.split('=')[1], before.scopeRevision])
  assert.deepEqual(audit, ['assign', 'assign', 'edit', 'edit'].map(action => ({ action, status: 403 })))
  assert.deepEqual(snapshot(await fixture.read(cookie), fixture.clock()), before)
})

test('foreign directory changes during review leave scoped versions usable', async t => {
  const fixture = await setup(t)
  const cookie = await fixture.cookie()
  const before = snapshot(await fixture.read(cookie), fixture.clock())
  const list = fixture.directory.list
  fixture.directory.list = () => list().map(member =>
    member.id === 'hidden' ? Object.freeze({ ...member }) : member)
  assert.deepEqual(snapshot(await fixture.read(cookie), fixture.clock()), before)
  const result = await fixture.change(cookie, command(before, 'assign', 'inside'))
  assert.equal(snapshot(result, fixture.clock()).rows[0].teamId, 'inside')
})
