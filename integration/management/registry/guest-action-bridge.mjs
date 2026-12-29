import { openLocalRoom } from '../../../client/src/lib/room.ts'
import { openSyntheticGuestControl } from './guest-control-grade.mjs'

const restricted = new Set(['device', 'file', 'shell'])
export function staleGuestAction(kind) {
  const action = kind === 'status' || kind === 'basic-indicator' ? 'basic-indicator'
    : restricted.has(kind) ? kind : 'unknown'
  return { action, decision: 'deny', reason: 'binding-stale' }
}

export function createGuestActionBridge({ source, gates, clock, hostApprovalKey } = {}) {
  if (hostApprovalKey === undefined) return
  const local = openLocalRoom(true, gates)
  let binding
  const grade = openSyntheticGuestControl({
    source, gates, clock, hostApprovalKey, hostOptIn: true,
    trustedBinding: viewer => viewer === 1 ? binding : undefined,
  })
  if (!local || !grade) return

  function clear(reason = 'departed') {
    if (!binding) return false
    const { membership } = binding.reader
    const removed = grade.remove(membership, reason)
    local.remove(membership, reason === 'revoked' ? 'revoked' : 'disconnected')
    binding = undefined
    return removed
  }

  return Object.freeze({
    bind(tab, participation) {
      clear()
      const reader = local.invite(1, 'view-only')
      if (!reader) return
      binding = Object.freeze({ reader, tab, authority: participation })
      if (!grade.join(binding)) clear()
    },
    clear,
    close() {
      clear()
      grade.close()
      local.close()
    },
    propose: () => binding && grade.propose(binding.reader.membership),
    approve: token => !!binding && grade.approve(binding.reader.membership, token),
    request(tab, participation, kind) {
      if (!binding || binding.tab !== tab || binding.authority !== participation) {
        return staleGuestAction(kind)
      }
      if (kind === 'status') return grade.check(tab, binding.reader.membership, participation)
      return grade.request(tab, binding.reader.membership, participation, kind)
    },
  })
}
