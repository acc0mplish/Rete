import { actorHash } from './receipts.mjs'
import { validPool, unavailable } from './relay-incident-state.mjs'
import { createRelayNoticeAudit } from './relay-notice-audit.mjs'
import { createRelayNoticeLedger, isNoticeRevision } from './relay-notice-ledger.mjs'
import { collectRelayNotices } from './relay-notice-scope.mjs'
import { fail } from './validation.mjs'

const pageSize = 20
const invalid = () => fail(400, 'invalid-query')
const decimal = raw => {
  const value = Number(raw)
  if (!Number.isSafeInteger(value) || String(value) !== raw) invalid()
  return value
}

function parseRead(params) {
  if (!(params instanceof URLSearchParams)) invalid()
  if (params.size === 0) return null
  if (params.size !== 3 || !params.has('pool') || !params.has('revision') || !params.has('offset')) invalid()
  const pool = decimal(params.get('pool'))
  const revision = params.get('revision')
  const offset = decimal(params.get('offset'))
  if (!validPool(pool) || !isNoticeRevision(revision) || offset < 0 || offset % pageSize !== 0) invalid()
  return { pool, revision, offset }
}

function parseAck(body) {
  if (body === null || typeof body !== 'object' ||
      ![Object.prototype, null].includes(Object.getPrototypeOf(body)) ||
      Reflect.ownKeys(body).length !== 2 || !Object.hasOwn(body, 'pool') || !Object.hasOwn(body, 'revision')) invalid()
  const { pool, revision } = body
  if (!validPool(pool) || !isNoticeRevision(revision)) invalid()
  return { pool, revision }
}

function match(groups, { pool, revision }) {
  const group = groups.get(pool)
  if (!group || group.revision !== revision) fail(409, 'stale-review')
  return group
}

function guarded(operation) {
  try {
    return operation()
  } catch (error) {
    if (error?.status) throw error
    unavailable()
  }
}

export function createRelayNotices({ db, organizationId, scope, transact, readScopedDevices, checkActiveBinding, incidents }) {
  // Startup shares the episode migration transaction. Each later review opens its own.
  const { audit, ledger } = guarded(() => {
    const audit = createRelayNoticeAudit(db, organizationId)
    const ledger = createRelayNoticeLedger(db, organizationId)
    ledger()
    return { audit, ledger }
  })

  function review(member, parse, input, operation) {
    return guarded(() => transact(() => {
      const access = scope(member)
      if (!access.admin) fail(403, 'forbidden')
      const request = parse(input)
      const actor = actorHash(access.configured)
      const now = Date.now()
      const asOf = new Date(now).toISOString()
      const groups = collectRelayNotices({
        access, now, acknowledged: ledger().get(actor), readScopedDevices, checkActiveBinding, incidents,
      })
      return operation({ request, actor, asOf, groups, scopeRevision: access.revision })
    }))
  }

  return {
    read(member, params) {
      return review(member, parseRead, params, ({ request, actor, asOf, groups, scopeRevision }) => {
        if (request === null) {
          const items = [...groups.values()].sort((left, right) => left.pool - right.pool)
            .map(({ pool, revision, affected, unread, lastFailureAt }) => ({ pool, revision, affected, unread, lastFailureAt }))
          audit.read(actor, asOf, items.length)
          return { scopeRevision, asOf, items }
        }
        const { pool, revision, affected, unread, devices } = match(groups, request)
        const { offset } = request
        if (offset >= affected) invalid()
        const items = devices.sort((left, right) => left.item.id < right.item.id ? -1 : 1)
          .slice(offset, offset + pageSize).map(({ item }) => item)
        audit.read(actor, asOf, items.length)
        return { scopeRevision, asOf, pool, revision, affected, unread, offset, items }
      })
    },
    ack(member, body) {
      return review(member, parseAck, body, ({ request, actor, asOf, groups, scopeRevision }) => {
        const { pool, revision, affected, devices } = match(groups, request)
        const episodes = devices.filter(({ item }) => !item.acknowledged).map(({ episode }) => episode).sort()
        if (episodes.length > 0) {
          for (const episode of episodes) audit.ack(actor, pool, revision, asOf, episode)
          audit.confirmation(actor, pool, revision, asOf, episodes.length, JSON.stringify(episodes))
          ledger()
        }
        return { scopeRevision, pool, revision, affected, acknowledged: true }
      })
    },
  }
}
