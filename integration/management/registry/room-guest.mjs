import { createRoomInvitations, roomGuestGatesAllow } from './room-invitations.mjs'

export const ROOM_GUEST_FIXTURE_SOURCE = 'https://rete-room-guest-fixture.invalid'
export const ROOM_GUEST_SURFACES = Object.freeze({
  webView: true, input: false, terminal: false, device: false,
})

export function openSyntheticGuestRoom({ source, hostOptIn, gates, now } = {}) {
  if (source !== ROOM_GUEST_FIXTURE_SOURCE || hostOptIn !== true ||
      !roomGuestGatesAllow(gates) || typeof now !== 'function') return

  // Instance-local handles represent fixed fixture identities.
  const operator = Object.freeze({ account: 'operator', organization: 'fixture-org' })
  const guest = Object.freeze({ account: 'guest', organization: operator.organization })
  const room = Object.freeze({ id: 'fixture-room', organization: operator.organization })
  const invitations = createRoomInvitations(now)
  let generation = 0
  let membership
  let session
  let closed = false

  function endParticipation() {
    invitations.clear()
    membership = undefined
    session = undefined
  }

  function close() {
    closed = true
    endParticipation()
  }

  return Object.freeze({
    operator,
    guest,
    room,
    issue(actor, account, target) {
      if (closed || actor !== operator || account !== guest || target !== room ||
          session || generation === Number.MAX_SAFE_INTEGER) return
      endParticipation()
      const next = Object.freeze({ account, organization: room.organization, room, generation: ++generation })
      const credential = invitations.issue(next)
      if (credential === undefined) return
      membership = next
      return Object.freeze({ credential, membership })
    },
    join(account, claim, credential) {
      if (closed || account !== guest || !membership || claim !== membership) return
      if (!invitations.consume(credential, membership) || closed || claim !== membership) return
      session = Object.freeze({ membership, scope: 'view-only' })
      return session
    },
    allows(participation, surface) {
      return !closed && session !== undefined && participation === session && surface === 'webView'
    },
    revoke(actor, claim) {
      if (closed || actor !== operator || !membership || claim !== membership) return false
      endParticipation()
      return true
    },
    leave(account, participation) {
      if (closed || account !== guest || !session || participation !== session) return false
      endParticipation()
      return true
    },
    updateGates(next) {
      if (!roomGuestGatesAllow(next)) close()
    },
    close,
  })
}
