import { createHash, randomUUID } from 'node:crypto'
import { addressBookEvent, latestTransitions, relayCode, targetFields } from './address-book-history.mjs'
import { authorizeDelegation, conflict, delegationInput, invalid, sameTarget, unavailable } from './address-book-delegation.mjs'
import { projectAddressBook } from './address-book-projection.mjs'
import { actorHash, isOperationId } from './receipts.mjs'
import { isDeviceId, isSiteId } from './validation.mjs'

const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const positive = value => Number.isSafeInteger(value) && value > 0
const version = value => typeof value === 'string' && /^[0-9a-f]{64}$/.test(value)
const actions = ['edit', 'grant', 'reshare', 'revoke']

export function createAddressBookPermissions(context, transact) {
  const { organizationId, scope, retainUntilFor } = context
  return (principal, request) => {
    const { action, operationId, target, editVersion, scopeRevision } = request ?? {}
    if (!actions.includes(action) || !isOperationId(operationId) || !target || !version(editVersion)) invalid()
    const input = action === 'edit' ? { alias: request.alias } : delegationInput(request)
    if (action === 'edit' && (typeof input.alias !== 'string' || input.alias.length > 128 ||
        !input.alias.trim() || /\p{Cc}/u.test(input.alias))) invalid()
    return transact((snapshot, events, receipts) => {
      const access = scope(principal)
      if (snapshot.organizationId !== organizationId || !positive(snapshot.authorityEpoch) ||
          !Number.isSafeInteger(snapshot.now) || snapshot.now < 0) unavailable()
      const rows = snapshot.devices.filter(row => row.organizationId === organizationId && relayCode(row) === relayCode(target))
      const [row] = rows
      if (!row || !access.allowed.has(row.siteId) || row.state !== 'active' ||
          !positive(row.retainUntil) || snapshot.now >= row.retainUntil) unavailable()
      if (rows.length !== 1) unavailable()
      const transition = latestTransitions(events, organizationId)(row)
      if (!isDeviceId(row.relayId) || !isDeviceId(row.code) || !isOperationId(row.binding) ||
          !isSiteId(row.siteId) || !(row.groupId === null || version(row.groupId)) ||
          !positive(row.generation) || !positive(row.scopeEpoch) || !version(row.editVersion) ||
          !Array.isArray(row.teamIds) || Object.hasOwn(row, 'deletedAt') || Object.hasOwn(row, 'recoverUntil') ||
          (transition && !['restore', 'move'].includes(transition.action)) ||
          row.retainUntil !== retainUntilFor({ organizationId, relayId: row.relayId, code: row.code,
            binding: row.binding, generation: row.generation })) unavailable()

      const current = Object.fromEntries(targetFields.map(field => [field, row[field]]))
      const fingerprint = digest([action, targetFields.map(field => target[field]), editVersion, scopeRevision, input])
      const actor = actorHash(access.configured)
      const saved = receipts.get(actor, operationId)
      // A move retires team membership, but an admin can still identify their own prior grant.
      if (action === 'grant' && access.admin && access.allowed.has(target.siteId) &&
          access.revision === scopeRevision && transition?.action === 'move' &&
          access.allowed.has(transition.previousSite) && row.binding === target.binding &&
          row.generation === target.generation &&
          row.scopeEpoch > target.scopeEpoch && saved?.fingerprint === fingerprint &&
          saved.authorityEpoch === snapshot.authorityEpoch) conflict()
      let revokedGrant
      if (action === 'edit') {
        if (!projectAddressBook(context, principal, snapshot, {
          target: current, scopeRevision: access.revision, operation: 'edit', editVersion: row.editVersion,
        })) unavailable()
      } else {
        revokedGrant = authorizeDelegation(context, principal, snapshot, row, access, { action, target: current }, input)
      }
      if (!sameTarget(row, target) || access.revision !== scopeRevision) conflict()
      if (saved) {
        if (saved.fingerprint !== fingerprint || saved.authorityEpoch !== snapshot.authorityEpoch) conflict()
        if (saved.result.grantId && action !== 'revoke' &&
            (snapshot.revoked.has(saved.result.grantId) || !snapshot.grants.some(grant => grant.id === saved.result.grantId &&
              grant.organizationId === organizationId && grant.state === 'active' && snapshot.now < grant.expiresAt))) unavailable()
        return saved.result
      }
      if (row.editVersion !== editVersion) conflict()

      const result = {}
      if (action === 'edit') row.alias = input.alias
      else if (action === 'revoke') {
        if (snapshot.revoked.has(revokedGrant.id)) unavailable()
        snapshot.revoked.add(revokedGrant.id)
        result.grantId = revokedGrant.id
      } else {
        result.grantId = randomUUID()
        snapshot.grants.push({
          ...input, id: result.grantId, organizationId, authorityEpoch: snapshot.authorityEpoch,
          target: Object.fromEntries(targetFields.map(field => [field, row[field]])), state: 'active',
          issuerId: access.configured.id, issuerRevision: access.revision, startsAt: snapshot.now,
        })
      }
      row.editVersion = digest(randomUUID())
      result.editVersion = row.editVersion
      // Permission audit events share the ledger but must not shadow retention transitions.
      const { lifecycle, ...event } = addressBookEvent(access, action, row, snapshot.now)
      events.push({ ...event, targetHash: lifecycle, operationId, ...result })
      receipts.put(actor, operationId, { fingerprint, authorityEpoch: snapshot.authorityEpoch, result })
      return result
    })
  }
}
