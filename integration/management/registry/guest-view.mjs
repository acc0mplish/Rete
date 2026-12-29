import { openSyntheticGuestRoom } from './room-guest.mjs'
import { roomGuestGatesAllow } from './room-invitations.mjs'

import { createGuestActionBridge, staleGuestAction } from './guest-action-bridge.mjs'

const denied = Object.freeze({ status: 'denied' })
const columns = 6
const rows = 4
let lastRevision = 0

export function createGuestView({ source, gates, now, hostApprovalKey } = {}) {
  const room = openSyntheticGuestRoom({ source, hostOptIn: true, gates, now })
  if (!room) return

  const actions = createGuestActionBridge({ source, gates, clock: now, hostApprovalKey })
  const { operator, guest } = room
  let revision
  let invitation
  let participation
  let joiningTab
  let sequence = 0
  let presented = 0
  let expiry
  let deadline
  const heartbeatMs = 2000

  function disconnect() {
    if (!participation) return false
    if (!room.leave(guest, participation)) return false
    clear()
    return true
  }

  function expire() {
    if (participation && performance.now() >= deadline) disconnect()
  }

  function renew() {
    clearTimeout(expiry)
    deadline = performance.now() + heartbeatMs
    const joined = participation
    function check() {
      if (joined !== participation) return
      const remaining = deadline - performance.now()
      if (remaining <= 0) disconnect()
      else expiry = setTimeout(check, Math.ceil(remaining)).unref()
    }
    expiry = setTimeout(check, heartbeatMs).unref()
  }

  function clear() {
    actions?.clear()
    clearTimeout(expiry)
    revision = undefined
    invitation = undefined
    participation = undefined
    joiningTab = undefined
    sequence = 0
    presented = 0
  }

  function close() {
    room.close()
    clear()
    actions?.close()
  }

  return Object.freeze({
    operator,
    guest,
    get revision() { return revision },
    issue(actor) {
      expire()
      if (actor !== operator || participation || lastRevision === Number.MAX_SAFE_INTEGER) return false
      invitation = room.issue(actor, guest, room.room)
      revision = invitation ? ++lastRevision : undefined
      return invitation !== undefined
    },
    revoke(actor) {
      if (actor !== operator || !invitation || !room.revoke(actor, invitation.membership)) {
        return false
      }
      clear()
      return true
    },
    updateGates(next) {
      if (!roomGuestGatesAllow(next)) close()
    },
    // Private broker handle. Never serialize participation or trust tab IDs from guests.
    disconnect(actor, tab, expected) {
      return expected === revision && actor === guest && tab === joiningTab && disconnect()
    },
    observe(actor, tab, binding) {
      if (!binding || binding !== revision) return
      expire()
      if (actor !== guest || tab !== joiningTab || !room.allows(participation, 'webView')) return
      const joined = participation
      return expected => {
        expire()
        if (joined !== participation || !room.allows(joined, 'webView')) return false
        if (expected === 0) { renew(); return true }
        if (expected !== sequence || expected !== presented + 1) return false
        presented = expected
        return true
      }
    },
    proposeAction(actor, expected) {
      expire()
      if (actor === operator && participation && expected === revision) return actions?.propose()
    },
    approveAction(actor, token, expected) {
      expire()
      return actor === operator && expected === revision && actions?.approve(token) === true
    },
    revokeAction(actor, expected) {
      expire()
      if (actor !== operator || expected !== revision || actions?.clear('revoked') !== true) return false
      actions.bind(joiningTab, participation)
      return true
    },
    requestAction(actor, tab, kind, expected, frame) {
      expire()
      if (!actions || actor !== guest || tab !== joiningTab || expected !== revision ||
          !room.allows(participation, 'webView') || frame !== presented ||
          presented !== sequence || presented === 0) return staleGuestAction(kind)
      return actions.request(tab, participation, kind)
    },
    request(actor, tab, action, expected) {
      expire()
      if (!expected || expected !== revision) return denied
      if (actor !== guest || tab === null || typeof tab !== 'object') return denied

      if (action === 'join') {
        if (!invitation || participation) return denied
        participation = room.join(actor, invitation.membership, invitation.credential)
        if (!participation) return denied
        joiningTab = tab
        actions?.bind(tab, participation)
        renew()
        return { status: 'joined' }
      }

      if (tab !== joiningTab || !room.allows(participation, 'webView')) return denied

      if (action === 'leave' && room.leave(actor, participation)) {
        clear()
        return { status: 'left' }
      }

      if (action !== 'frame' || sequence === Number.MAX_SAFE_INTEGER) return denied
      const tile = sequence % (columns * rows)
      sequence++
      return { status: 'frame', sequence, column: tile % columns, row: Math.floor(tile / columns) }
    },
    close,
  })
}
