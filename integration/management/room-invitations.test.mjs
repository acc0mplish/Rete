import assert from 'node:assert/strict'
import { test } from 'node:test'
import { createRoomInvitations, ROOM_INVITATION_TTL_MS } from './registry/room-invitations.mjs'

test('fixture credentials are opaque, identity-bound and consumed once', async () => {
  const invitations = createRoomInvitations(() => 10)
  const membership = Object.freeze({ account: 'fixture' })
  const credential = invitations.issue(membership)
  assert.equal(typeof credential, 'symbol')
  assert.equal(JSON.stringify({ credential }), '{}')
  assert.equal(invitations.consume(Symbol(), membership), false)
  assert.equal(invitations.consume(credential, { ...membership }), false)
  const consume = () => Promise.resolve().then(() => invitations.consume(credential, membership))
  assert.deepEqual(await Promise.all([consume(), consume()]), [true, false])
})

test('expiry boundary, clock rollback and clearing permanently discard a claim', () => {
  const membership = Object.freeze({})
  let time = 10
  const invitations = createRoomInvitations(() => time)
  let credential = invitations.issue(membership)
  time += ROOM_INVITATION_TTL_MS
  assert.equal(invitations.consume(credential, membership), false)
  time--
  assert.equal(invitations.consume(credential, membership), false)
  credential = invitations.issue(membership)
  time--
  assert.equal(invitations.consume(credential, membership), false)
  credential = invitations.issue(membership)
  invitations.clear()
  assert.equal(invitations.consume(credential, membership), false)
  time = NaN
  assert.equal(invitations.issue(membership), undefined)
})
