import { generateKeyPairSync } from 'node:crypto'
import { signRoomApproval } from '../../registry/room-approval.mjs'

const { publicKey, privateKey } = generateKeyPairSync('ed25519')

export function guestActionDriver(getRoom, tabs, clock, expire) {
  return {
    hostApprovalKey: publicKey,
    handle({ op, role, tab, kind, expected, sequence }) {
      const room = getRoom()
      if (op === 'guest-action') {
        return room.requestAction(room[role], tabs.get(tab), kind, expected, sequence)
      }
      if (role !== 'operator' || !Number.isSafeInteger(expected) || expected !== room.revision) return false
      if (op === 'action-revoke') return room.revokeAction(room.operator, expected)
      if (op === 'action-expire') { expire(); return true }
      if (op === 'action-approve') {
        const proposal = room.proposeAction(room.operator, expected)
        return !!proposal && room.approveAction(room.operator,
          signRoomApproval(privateKey, { ...proposal, expiresAt: clock() + 100 }), expected)
      }
      return false
    },
  }
}
