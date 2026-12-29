import { createHash, randomUUID } from 'node:crypto'
import { createMoveProof, validGroup } from './address-book-move-proof.mjs'
import { projectAddressBook } from './address-book-projection.mjs'
import {
  addressBookEvent, latestTransitions, matchesDeletion, relayCode, retireAddressBookGrants,
  scopedAddressBookHistory, targetFields,
} from './address-book-history.mjs'
import { isOperationId } from './receipts.mjs'
import { fail, isDeviceId, isSiteId } from './validation.mjs'

const unavailable = () => fail(404, 'not-found')
const conflict = () => fail(409, 'stale-address-book')
const timestamp = value => Number.isSafeInteger(value) && value >= 0
const positive = value => timestamp(value) && value > 0
const deadline = (at, limit, duration) => duration >= limit - at ? limit : at + duration
const trashItem = row => ({
  ...Object.fromEntries(targetFields.map(field => [field, row[field]])),
  alias: row.alias, editVersion: row.editVersion, recoverUntil: row.recoverUntil,
})

// transact supplies one current snapshot and its audit ledger, committing both or neither.
export function createAddressBookRetention({ organizationId, scope, members, transact, retentionMs, retainUntilFor,
  readMoveDestination }) {
  if (!positive(retentionMs) || typeof retainUntilFor !== 'function') throw new RangeError('invalid retention')
  const context = { organizationId, scope, members }
  const inspectMove = createMoveProof(readMoveDestination)

  function validator(snapshot, events) {
    const latest = latestTransitions(events, organizationId)
    return row => {
      const { relayId, code, binding, generation, retainUntil, deletedAt, recoverUntil } = row
      if (!timestamp(snapshot.now) || !isDeviceId(relayId) || !isDeviceId(code) || !isOperationId(binding) ||
          !positive(generation) || !positive(row.scopeEpoch) || !isSiteId(row.siteId) || !validGroup(row.groupId) ||
          row.editVersion === null || !validGroup(row.editVersion) || !Array.isArray(row.teamIds) ||
          !positive(retainUntil) || retainUntil !== retainUntilFor({ organizationId, relayId, code, binding, generation })) {
        return false
      }
      const event = latest(row)
      if (row.state === 'active') {
        return !Object.hasOwn(row, 'deletedAt') && !Object.hasOwn(row, 'recoverUntil') &&
          (!event || ['restore', 'move'].includes(event.action))
      }
      return row.state === 'deleted' && row.teamIds.length === 0 && timestamp(deletedAt) &&
        deletedAt <= snapshot.now && positive(recoverUntil) && deletedAt < recoverUntil &&
        recoverUntil === deadline(deletedAt, retainUntil, retentionMs) && matchesDeletion(event, row)
    }
  }

  function adminAccess(principal, scopeRevision) {
    const access = scope(principal)
    if (!access.admin) fail(403, 'forbidden')
    if (access.revision !== scopeRevision) conflict()
    return access
  }

  function admin(principal, scopeRevision, operation) {
    return transact((snapshot, events) => {
      const access = adminAccess(principal, scopeRevision)
      if (snapshot.organizationId !== organizationId || !timestamp(snapshot.now)) unavailable()
      return operation(snapshot, events, access)
    })
  }

  function change(principal, request, preview = false) {
    const { action, target, editVersion, scopeRevision } = request ?? {}
    if (!['delete', 'restore', 'move'].includes(action) || !target) fail(400, 'invalid-query')
    return admin(principal, scopeRevision, (snapshot, events, access) => {
      const rows = snapshot.devices.filter(row => row.organizationId === organizationId &&
        relayCode(row) === relayCode(target))
      const [row] = rows
      const restoring = action === 'restore'
      const now = snapshot.now
      if (!row || !access.allowed.has(row.siteId) || !validator(snapshot, events)(row) || now >= row.retainUntil ||
          row.state !== (restoring ? 'deleted' : 'active') ||
          (restoring && now >= row.recoverUntil)) unavailable()
      if (rows.length !== 1 || !targetFields.every(field => row[field] === target[field]) ||
          row.editVersion !== editVersion || !Number.isSafeInteger(row.scopeEpoch + 1)) conflict()

      const previousSite = row.siteId
      if (action === 'move') {
        const result = inspectMove(snapshot, row, access, request, () => adminAccess(principal, scopeRevision), preview)
        if (preview) return result
        const destination = result
        row.siteId = destination.siteId
        row.groupId = destination.groupId
      }
      if (action === 'delete') {
        row.state = 'deleted'
        row.deletedAt = now
        row.recoverUntil = deadline(now, row.retainUntil, retentionMs)
      } else {
        row.state = 'active'
        delete row.deletedAt
        delete row.recoverUntil
      }
      retireAddressBookGrants(snapshot, row)
      row.teamIds = []
      row.scopeEpoch++
      row.editVersion = createHash('sha256').update(randomUUID()).digest('hex')
      events.push(addressBookEvent(access, action, row, now, previousSite))
      return action === 'delete' ? trashItem(row) : { scopeEpoch: row.scopeEpoch, editVersion: row.editVersion }
    })
  }

  function purge(principal, scopeRevision) {
    return admin(principal, scopeRevision, (snapshot, events, access) => {
      let removed = 0
      const valid = validator(snapshot, events)
      snapshot.devices = snapshot.devices.filter(row => {
        if (row.organizationId !== organizationId || !access.allowed.has(row.siteId) || !valid(row) ||
            !(snapshot.now >= row.retainUntil ||
              (row.state === 'deleted' && snapshot.now >= row.recoverUntil))) return true
        retireAddressBookGrants(snapshot, row)
        events.push(addressBookEvent(access, 'purge', row, snapshot.now))
        removed++
        return false
      })
      return removed
    })
  }

  return {
    change: (principal, request) => change(principal, request),
    previewMove: (principal, request) => change(principal, { ...request, action: 'move' }, true),
    purge,
    read: (principal, query) => transact((snapshot, events) => {
      const valid = validator(snapshot, events)
      // Keep invalid identities in the projection's duplicate checks.
      const devices = snapshot.devices.map(row => row.organizationId === organizationId && !valid(row)
        ? { ...row, state: 'invalid' } : row)
      return projectAddressBook(context, principal, { ...snapshot, devices }, query)
    }),
    trash: (principal, revision) => admin(principal, revision, (snapshot, events, access) => {
      const valid = validator(snapshot, events)
      return snapshot.devices.filter(row => row.organizationId === organizationId && access.allowed.has(row.siteId) &&
        row.state === 'deleted' && valid(row) && snapshot.now < row.recoverUntil).map(trashItem)
    }),
    history: (principal, revision) => admin(principal, revision, (snapshot, events, access) =>
      scopedAddressBookHistory(events, organizationId, access.allowed)),
  }
}
