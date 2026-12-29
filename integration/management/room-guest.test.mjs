import assert from 'node:assert/strict'
import { test } from 'node:test'
import { ROOM_INVITATION_TTL_MS } from './registry/room-invitations.mjs'
import { openSyntheticGuestRoom, ROOM_GUEST_FIXTURE_SOURCE } from './registry/room-guest.mjs'

const gates = {
  includedInBuild: true, enabled: true, organizationAllows: true, entitled: true, supportsViewOnly: true,
}
const setup = overrides => openSyntheticGuestRoom({
  source: ROOM_GUEST_FIXTURE_SOURCE, hostOptIn: true, gates, now: () => 100, ...overrides,
})
const issue = fixture => fixture.issue(fixture.operator, fixture.guest, fixture.room)
const join = (fixture, invite) => fixture.join(fixture.guest, invite.membership, invite.credential)

test('only the fixed source and authentic operator, account and room can issue', () => {
  assert.equal(setup({ source: 'https://external.invalid' }), undefined)
  assert.equal(setup({ hostOptIn: false }), undefined)
  const fixture = setup()
  const { operator, guest, room } = fixture
  const other = setup()
  assert.equal(fixture.issue({ ...operator }, guest, room), undefined)
  assert.equal(fixture.issue(operator, other.guest, room), undefined)
  assert.equal(fixture.issue(operator, guest, other.room), undefined)
  const invite = issue(fixture)
  assert.equal(fixture.join(other.guest, invite.membership, invite.credential), undefined)
  assert.equal(fixture.join(guest, { ...invite.membership, organization: 'wrong' }, invite.credential), undefined)
  assert.equal(fixture.join(guest, invite.membership, Symbol()), undefined)
  const session = join(fixture, invite)
  assert.equal(session.scope, 'view-only')
  assert.equal(fixture.allows(session, 'webView'), true)
  assert.equal(fixture.allows({ ...session }, 'webView'), false)
  for (const surface of ['input', 'terminal', 'device', 'toString']) {
    assert.equal(fixture.allows(session, surface), false)
  }
  assert.equal(join(fixture, invite), undefined)
  assert.equal(issue(fixture), undefined)
  assert.equal(fixture.leave(guest, session), true)
  assert.equal(fixture.allows(session, 'webView'), false)
  assert.equal(join(fixture, invite), undefined)
  const next = issue(fixture)
  assert.ok(next.membership.generation > invite.membership.generation)
  assert.equal(fixture.join(guest, invite.membership, next.credential), undefined)
  assert.equal(fixture.revoke(operator, invite.membership), false)
  assert.equal(fixture.revoke(operator, next.membership), true)
  assert.equal(join(fixture, next), undefined)
  const activeInvite = issue(fixture)
  const active = join(fixture, activeInvite)
  assert.equal(fixture.revoke(operator, activeInvite.membership), true)
  assert.equal(fixture.allows(active, 'webView'), false)
})

test('every gate denies opening and invalidates active or pending participation', () => {
  for (const gate of Object.keys(gates)) {
    const denied = { ...gates, [gate]: false }
    assert.equal(setup({ gates: denied }), undefined)
    const fixture = setup()
    const pending = setup()
    const active = join(fixture, issue(fixture))
    const invite = issue(pending)
    fixture.updateGates(denied)
    pending.updateGates(denied)
    fixture.updateGates(gates)
    assert.equal(fixture.allows(active, 'webView'), false)
    assert.equal(issue(fixture), undefined)
    assert.equal(join(pending, invite), undefined)
  }
  const fixture = setup()
  const invite = issue(fixture)
  fixture.close()
  assert.equal(join(fixture, invite), undefined)
  assert.equal(issue(fixture), undefined)
})

test('expiry at the join boundary and closing an active room invalidate access', () => {
  let time = 100
  const fixture = setup({ now: () => time })
  const expired = issue(fixture)
  time += ROOM_INVITATION_TTL_MS
  assert.equal(join(fixture, expired), undefined)
  time--
  assert.equal(join(fixture, expired), undefined)
  const session = join(fixture, issue(fixture))
  assert.ok(session)
  fixture.close()
  assert.equal(fixture.allows(session, 'webView'), false)
  assert.equal(fixture.leave(fixture.guest, session), false)
})
