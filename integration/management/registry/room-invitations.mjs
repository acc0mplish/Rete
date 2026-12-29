export const ROOM_INVITATION_TTL_MS = 60_000

const gateKeys = [
  'includedInBuild', 'enabled', 'organizationAllows', 'entitled', 'supportsViewOnly',
]

export function roomGuestGatesAllow(gates) {
  return gateKeys.every(key => gates?.[key] === true)
}

export function createRoomInvitations(now) {
  let pending

  return Object.freeze({
    issue(membership) {
      const issuedAt = now()
      const expiresAt = issuedAt + ROOM_INVITATION_TTL_MS
      if (!Number.isSafeInteger(issuedAt) || issuedAt < 0 ||
          !Number.isSafeInteger(expiresAt) || pending) return
      const credential = Symbol()
      pending = { credential, membership, issuedAt, expiresAt }
      return credential
    },
    consume(credential, membership) {
      if (!pending || pending.credential !== credential || pending.membership !== membership) return false
      const invitation = pending
      pending = undefined
      const time = now()
      return Number.isSafeInteger(time) && time >= invitation.issuedAt && time < invitation.expiresAt
    },
    clear() {
      pending = undefined
    },
  })
}
