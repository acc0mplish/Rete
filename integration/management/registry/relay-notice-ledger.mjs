import { isOperationId } from './receipts.mjs'
import { timestamp, unavailable, validPool } from './relay-incident-state.mjs'

export const isNoticeRevision = value =>
  typeof value === 'string' && value.length === 64 && /^[0-9a-f]{64}$/.test(value)

export function createRelayNoticeLedger(db, organizationId) {
  const acknowledgements = db.prepare('SELECT * FROM relay_notice_ack')
  const confirmations = db.prepare('SELECT * FROM relay_notice_ack_audit')
  const key = (actor, episode) => actor + episode

  function verifyRow(row) {
    if (row.organization_id !== organizationId ||
        !isNoticeRevision(row.actor_hash) || !validPool(row.pool) || !isNoticeRevision(row.revision)) unavailable()
    timestamp(row.recorded_at)
  }

  return function verifyLedger() {
    const expected = new Map()
    const requests = new Set()
    for (const row of confirmations.all()) {
      verifyRow(row)
      const request = JSON.stringify([row.actor_hash, row.pool, row.revision])
      if (requests.has(request)) unavailable()
      requests.add(request)
      const episodes = JSON.parse(row.episode_ids)
      if (!Array.isArray(episodes) ||
          !Number.isSafeInteger(row.ack_count) || row.ack_count < 1 ||
          episodes.length !== row.ack_count || JSON.stringify(episodes) !== row.episode_ids) unavailable()
      for (const [index, episode] of episodes.entries()) {
        if (!isOperationId(episode) || (index > 0 && episodes[index - 1] >= episode)) unavailable()
        const id = key(row.actor_hash, episode)
        if (expected.has(id)) unavailable()
        expected.set(id, row)
      }
    }

    const byActor = new Map()
    for (const row of acknowledgements.all()) {
      verifyRow(row)
      const { actor_hash, episode_id } = row
      const id = key(actor_hash, episode_id)
      const audit = expected.get(id)
      if (!audit || row.pool !== audit.pool || row.revision !== audit.revision ||
          row.recorded_at !== audit.recorded_at) unavailable()
      expected.delete(id)
      if (!byActor.has(actor_hash)) byActor.set(actor_hash, new Map())
      byActor.get(actor_hash).set(episode_id, row.pool)
    }
    if (expected.size) unavailable()
    return byActor
  }
}
