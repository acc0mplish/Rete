import { createHash } from 'node:crypto'
import { fail } from './validation.mjs'

export const staleSupport = () => fail(409, 'stale-support')
export const supportActions = Object.freeze([
  'open', 'claim', 'controller-ack', 'host-ack', 'revoke', 'host-stop', 'offboard',
])
export const supportRevision = row => createHash('sha256')
  .update(JSON.stringify([row.binding, row.revision])).digest('hex')

export function advanceSupport(row, action, actor) {
  const next = { ...row, revision: row.revision + 1 }
  if (!Number.isSafeInteger(next.revision)) staleSupport()
  switch (action) {
    case 'claim':
      if (row.owner !== null || (row.revoked && !row.host_stop)) staleSupport()
      return { ...next, owner: actor, controller_ack: 0, host_ack: 0, revoked: 0, host_stop: 0 }
    case 'controller-ack':
      if (row.owner !== actor) fail(403, 'forbidden')
      if (row.controller_ack) staleSupport()
      return { ...next, controller_ack: 1 }
    case 'host-ack':
      if (!row.owner || !row.controller_ack || row.host_ack) staleSupport()
      return { ...next, host_ack: 1 }
    case 'revoke':
    case 'offboard':
      if (!row.owner) staleSupport()
      return { ...next, owner: null, controller_ack: 0, host_ack: 0, revoked: 1, host_stop: 0 }
    case 'host-stop':
      if (!row.revoked || row.host_stop) staleSupport()
      return { ...next, host_stop: 1 }
  }
  staleSupport()
}

export function projectSupport(row, actor) {
  return {
    deviceId: row.device_id, site: row.site, generation: row.generation, revision: supportRevision(row),
    assigned: row.owner !== null, assignedToYou: row.owner === actor,
    controllerAcknowledged: row.controller_ack === 1, hostAcknowledged: row.host_ack === 1,
    priorRevoked: row.revoked === 1, hostConfirmedStop: row.host_stop === 1,
  }
}
