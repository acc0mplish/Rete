import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fail } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const queryKeys = new Set(['q', 'site', 'stage', 'collection', 'cursor'])
const stages = new Set(['planned', 'awaiting', 'suspended'])
const collections = new Set(['all', 'outage', 'unflagged'])

function parseQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || seen.has(key) || value === '') fail(400, 'invalid-query')
    seen.add(key)
  }
  const q = params.get('q') ?? ''
  const stage = params.get('stage')
  const collection = params.get('collection')
  if (q.length > 64 || /[^A-Za-z0-9_-]/.test(q) || (stage !== null && !stages.has(stage)) ||
      (collection !== null && !collections.has(collection))) {
    fail(400, 'invalid-query')
  }
  return { q: q.toLowerCase(), site: params.get('site'), stage, collection, cursor: params.get('cursor') }
}

export function createOnboardingReader(plannedAssets, outages, devices, readUnreported) {
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()

  function readCursor(cursor, binding, now) {
    if (cursor.length > 512 || !/^[A-Za-z0-9_-]+\.[A-Za-z0-9_-]{43}$/.test(cursor)) {
      fail(400, 'cursor-expired')
    }
    const [payload, signature] = cursor.split('.')
    const received = Buffer.from(signature, 'base64url')
    if (!timingSafeEqual(sign(payload), received) || received.toString('base64url') !== signature) {
      fail(400, 'cursor-expired')
    }
    const [savedBinding, issuedAt, offset] = JSON.parse(Buffer.from(payload, 'base64url'))
    if (savedBinding !== binding || issuedAt > now || now - issuedAt >= cursorLifetime) {
      fail(400, 'cursor-expired')
    }
    return { issuedAt, offset }
  }

  function project({ id, name, site }, generation, stage) {
    return { id, name, siteId: site, generation, stage, collectionOutage: outages.has(site) }
  }

  return ({ revision, allowed, admin }, params) => {
    if (!admin) fail(403, 'forbidden')
    const { q, site, stage, collection, cursor } = parseQuery(params)
    const accepts = (id, siteId, rowStage) =>
      (site === null || siteId === site) &&
      (collection !== null || stage === null || rowStage === stage) &&
      id.toLowerCase().includes(q)
    const counts = collection === null ? null : {
      planned: { outage: 0, unflagged: 0 },
      awaiting: { outage: 0, unflagged: 0 },
      suspended: { outage: 0, unflagged: 0 },
    }
    const matching = []
    function add(row) {
      const { item } = row
      const bucket = item.collectionOutage ? 'outage' : 'unflagged'
      if (counts !== null) counts[item.stage][bucket]++
      if ((stage === null || stage === item.stage) &&
          (collection === null || collection === 'all' || collection === bucket)) matching.push(row)
    }

    for (const asset of plannedAssets) {
      if (allowed.has(asset.site) && accepts(asset.id, asset.site, 'planned')) {
        add({ item: project(asset, null, 'planned') })
      }
    }
    if (collection !== null || stage !== 'planned') {
      for (const saved of readUnreported(allowed)) {
        const rowStage = saved.report_suspended ? 'suspended' : 'awaiting'
        if (accepts(saved.id, saved.site, rowStage)) {
          add({
            item: project(devices.get(saved.id), saved.generation, rowStage),
            binding: saved.binding,
            controlRevision: saved.report_control_revision,
          })
        }
      }
    }
    matching.sort((a, b) => (a.item.id < b.item.id ? -1 : 1))
    const snapshot = [revision, q, site, stage, matching]
    if (counts !== null) snapshot.push(collection, counts)
    const binding = createHash('sha256')
      .update(JSON.stringify(snapshot)).digest('base64url')
    const now = Date.now()
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const items = matching.slice(offset, end).map(({ item }) => item)
    let nextCursor = null
    if (end < matching.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return { scopeRevision: revision, total: matching.length, items, nextCursor,
      ...(counts === null ? {} : { counts }) }
  }
}
