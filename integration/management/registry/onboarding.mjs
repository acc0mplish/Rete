import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fail } from './validation.mjs'

const pageSize = 20
const cursorLifetime = 5 * 60_000
const dayMs = 86_400_000
const queryKeys = new Set(['q', 'site', 'stage', 'collection', 'age', 'review', 'exception', 'reason', 'ownership', 'cursor'])
const stages = new Set(['planned', 'awaiting', 'suspended'])
const collections = new Set(['all', 'outage', 'unflagged'])
const ages = new Set(['all', 'day', 'unknown'])
const reviews = new Set(['all', 'missing', 'pending', 'approved', 'revoked'])
const exceptions = new Set(['all', 'none', 'blocked', 'ready', 'scheduled', 'mine'])
const reasons = new Set(['identity', 'approval', 'network', 'installation', 'other'])
const enrollmentKinds = new Set(['registered', 'moved', 'replaced', 'reactivated'])

function parseQuery(params) {
  const seen = new Set()
  for (const [key, value] of params) {
    if (!queryKeys.has(key) || seen.has(key) || value === '') fail(400, 'invalid-query')
    seen.add(key)
  }
  const q = params.get('q') ?? ''
  const stage = params.get('stage')
  const collection = params.get('collection')
  const age = params.get('age')
  const review = params.get('review')
  const exception = params.get('exception')
  const reason = params.get('reason')
  const ownership = params.get('ownership')
  if (q.length > 64 || /[^A-Za-z0-9_-]/.test(q) || (stage !== null && !stages.has(stage)) ||
      (collection !== null && !collections.has(collection)) ||
      (age !== null && (!ages.has(age) || stage !== 'awaiting' || collection === null)) ||
      (review !== null && (!reviews.has(review) || stage !== 'planned' || collection === null || age !== null)) ||
      (exception !== null && (!exceptions.has(exception) || stage !== 'planned' || collection === null || age !== null)) ||
      (reason !== null && (!reasons.has(reason) || exception === null || exception === 'none')) ||
      (ownership !== null && ((ownership !== 'mine' && ownership !== 'others') ||
        exception === null || exception === 'none' || exception === 'mine'))) {
    fail(400, 'invalid-query')
  }
  return { q: q.toLowerCase(), site: params.get('site'), stage, collection, age, review, exception, reason, ownership,
    cursor: params.get('cursor') }
}

function firstReportSince(saved, event, now) {
  if (!event || event.site !== saved.site || event.generation !== saved.generation ||
      !enrollmentKinds.has(event.kind)) return null
  const recordedAt = event.recorded_at
  const time = Date.parse(recordedAt)
  if (!Number.isFinite(time) || time > now ||
      recordedAt.length !== 24 || new Date(time).toISOString() !== recordedAt) return null
  return { kind: event.kind, recordedAt }
}

export function createOnboardingReader(plannedAssets, outages, devices, readUnreported, readLatestEvents,
  readEnrollmentReviews, enrollmentExceptions) {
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

  return (scope, params) => {
    const { revision, allowed, admin } = scope
    if (!admin) fail(403, 'forbidden')
    const { q, site, stage, collection, age, review, exception, reason, ownership, cursor } = parseQuery(params)
    const asOfTime = age === null ? null : Date.now()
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
          (collection === null || collection === 'all' || collection === bucket) &&
          (age !== 'unknown' || item.since === null) &&
          (age !== 'day' || (item.since !== null &&
            asOfTime - Date.parse(item.since.recordedAt) >= dayMs))) matching.push(row)
    }

    for (const asset of plannedAssets) {
      if (allowed.has(asset.site) && accepts(asset.id, asset.site, 'planned')) {
        add({ item: project(asset, null, 'planned') })
      }
    }
    if (collection !== null || stage !== 'planned') {
      const unreported = readUnreported(allowed)
      const events = age === null ? null : readLatestEvents(unreported
        .filter(saved => !saved.report_suspended && accepts(saved.id, saved.site, 'awaiting'))
        .map(saved => saved.id))
      for (const saved of unreported) {
        const rowStage = saved.report_suspended ? 'suspended' : 'awaiting'
        if (accepts(saved.id, saved.site, rowStage)) {
          const row = {
            item: project(devices.get(saved.id), saved.generation, rowStage),
            binding: saved.binding,
            controlRevision: saved.report_control_revision,
          }
          if (events !== null && rowStage === 'awaiting') {
            const event = events.get(saved.id)
            row.item.since = firstReportSince(saved, event, asOfTime)
            if (row.item.since !== null) row.enrollmentSequence = event.sequence
          }
          add(row)
        }
      }
    }
    matching.sort((a, b) => (a.item.id < b.item.id ? -1 : 1))
    let results = matching
    if (review !== null) {
      const current = readEnrollmentReviews(matching.map(({ item }) => ({
        id: item.id, site: item.siteId, name: item.name,
      })))
      for (const row of matching) {
        const saved = current.get(row.item.id)
        row.item.reviewState = saved?.state ?? 'missing'
        row.binding = saved?.binding ?? null
      }
      if (review !== 'all') results = matching.filter(({ item }) => item.reviewState === review)
    }
    let exceptionQueue
    let exceptionCounts
    if (exception !== null) {
      exceptionQueue = enrollmentExceptions.readQueue(scope, results.map(({ item }) => item.id))
      exceptionCounts = { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 }
      results = results.filter(({ item }) => {
        const state = exceptionQueue.rows.get(item.id).exception
        if (reason !== null && state?.reason !== reason) return false
        if (ownership !== null && (!state || state.mine !== (ownership === 'mine'))) return false
        const bucket = state?.retry ?? 'none'
        item.exception = state
        exceptionCounts[bucket]++
        if (state?.mine) exceptionCounts.mine++
        return exception === 'all' || exception === bucket || (exception === 'mine' && state?.mine)
      })
    }
    const snapshot = [revision, q, site, stage, results]
    if (counts !== null) snapshot.push(collection, counts)
    if (age !== null) snapshot.push(age)
    if (review !== null) snapshot.push(review, matching.map(({ item, binding }) => [item.id, binding, item.reviewState]))
    if (exceptionQueue) snapshot.push(exception, [...exceptionQueue.rows.values()].map(row => row.snapshot))
    if (reason !== null) snapshot.push(reason)
    if (ownership !== null) snapshot.push(['ownership', ownership])
    const binding = createHash('sha256')
      .update(JSON.stringify(snapshot)).digest('base64url')
    const now = asOfTime ?? Date.now()
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const items = results.slice(offset, end).map(({ item }) => item)
    let nextCursor = null
    if (end < results.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    if (exceptionQueue) enrollmentExceptions.auditQueue(exceptionQueue.actor, exception, results.length, items.length)
    return { scopeRevision: revision, total: results.length, items, nextCursor,
      ...(counts === null ? {} : { counts }),
      ...(exceptionQueue ? { exceptionCounts } : {}),
      ...(reason === null ? {} : { reason }),
      ...(ownership === null ? {} : { ownership }),
      ...(asOfTime === null ? {} : { asOf: new Date(asOfTime).toISOString() }) }
  }
}
