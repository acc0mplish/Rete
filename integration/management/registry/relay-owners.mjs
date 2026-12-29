import { unavailable, validPool } from './relay-incident-state.mjs'
import { isNoticeRevision } from './relay-notice-ledger.mjs'
import { collectRelayNotices } from './relay-notice-scope.mjs'
import { createRelayOwnerLedger } from './relay-owner-ledger.mjs'
import {
  currentRelayOwner, nextRelayOwnerEntries, relayOwnerEntries, relayOwnerView,
} from './relay-owner-state.mjs'
import { actorHash } from './receipts.mjs'
import { fail } from './validation.mjs'

const invalid = () => fail(400, 'invalid-query')
const stale = () => fail(409, 'stale-review')
const assignmentKeys = ['pool', 'revision', 'assignmentRevision', 'ownerId']

function parseRead(params) {
  if (!(params instanceof URLSearchParams) || params.size !== 2) invalid()
  const rawPool = params.get('pool')
  const pool = Number(rawPool)
  const revision = params.get('revision')
  if (!validPool(pool) || String(pool) !== rawPool || !isNoticeRevision(revision)) invalid()
  return { pool, revision }
}

function parseAssignment(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== assignmentKeys.length ||
      !assignmentKeys.every(key => Object.hasOwn(body, key))) invalid()
  const { pool, revision, assignmentRevision, ownerId } = body
  if (!validPool(pool) || !isNoticeRevision(revision) || !isNoticeRevision(assignmentRevision)) invalid()
  return { pool, revision, assignmentRevision, ownerId }
}

function guarded(operation) {
  try {
    return operation()
  } catch (error) {
    if (error?.status) throw error
    unavailable()
  }
}

export function createRelayOwners({ db, organizationId, members, scope, transact, readScopedDevices, checkActiveBinding, incidents }) {
  const initialize = () => createRelayOwnerLedger(db, organizationId)
  const ledger = guarded(() => db.isTransaction ? initialize() : transact(initialize))

  function administrator(member) {
    const access = scope(member)
    if (!access.admin) fail(403, 'forbidden')
    const actor = currentRelayOwner(members, access.configured.id)
    if (actor === null || actor !== actorHash(access.configured)) fail(403, 'forbidden')
    return { access, actor }
  }

  function review(member, parse, input, operation) {
    return guarded(() => transact(() => {
      const initial = administrator(member)
      const request = parse(input)
      const { access, actor } = administrator(member)
      if (initial.actor !== actor || initial.access.revision !== access.revision) fail(403, 'forbidden')
      const ownerHash = request.ownerId == null ? null : currentRelayOwner(members, request.ownerId)
      if (parse === parseAssignment && request.ownerId !== null && ownerHash === null) invalid()

      const snapshot = ledger.load()
      const now = Date.now()
      const groups = collectRelayNotices({ access, now, readScopedDevices, checkActiveBinding, incidents })
      const group = groups.get(request.pool)
      if (!group || group.revision !== request.revision) stale()

      const entries = relayOwnerEntries(organizationId, group, snapshot.state)
      const view = state => relayOwnerView(organizationId, access.revision, group, state, members)
      const reply = view(entries)
      const audit = [organizationId, group.pool, actor, new Date(now).toISOString(), group.revision]
      return operation({ request, snapshot, entries, view, reply, audit, ownerHash })
    }))
  }

  return {
    read(member, params) {
      return review(member, parseRead, params, ({ snapshot, entries, reply, audit }) => {
        ledger.write(snapshot, store => store.recordRead(snapshot.reads, [
          ...audit, reply.assignmentRevision, reply.affected, JSON.stringify(entries.map(([episode]) => episode)),
        ]))
        return reply
      })
    },
    assign(member, body) {
      return review(member, parseAssignment, body, ({ request, snapshot, entries, view, reply, audit, ownerHash }) => {
        if (request.assignmentRevision !== reply.assignmentRevision) stale()
        const next = nextRelayOwnerEntries(entries, request.ownerId, ownerHash)
        const changed = next.filter((entry, index) => entry !== entries[index])
        if (changed.length === 0) return reply

        const result = view(next)
        ledger.write(snapshot, store => {
          for (const [episode, generation, id, hash] of changed) {
            const row = [episode, organizationId, reply.pool, generation, id, hash]
            store.save(row)
            snapshot.state.set(episode, row)
          }
          store.recordChange(snapshot.changes, [
            ...audit, reply.assignmentRevision, result.assignmentRevision, reply.affected, changed.length,
            JSON.stringify(entries), JSON.stringify(next),
          ])
        })
        return result
      })
    },
  }
}
