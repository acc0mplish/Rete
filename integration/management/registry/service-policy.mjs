import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { reportState } from './bulk-preflight.mjs'
import { createPolicyChanges } from './policy-changes.mjs'
import { isPolicyChangeCondition, policyObservationEligible } from './policy-filter.mjs'
import { fail, isDeviceId } from './validation.mjs'

const permission = 'policy-evidence:read'
const pageSize = 20
const cursorLifetime = 5 * 60_000
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')
const queryKeys = new Set(['device', 'cursor', 'module', 'comparison', 'change'])
const moduleFields = new Map([['terminal', 'terminal'], ['clipboard.text-image', 'clipboard']])
const comparisons = new Set(['different', 'same', 'unknown'])

export function reconcileServicePolicy(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS service_policy_audit (
      received_at TEXT NOT NULL,
      service_id TEXT,
      organization_id TEXT,
      site_id TEXT,
      group_id TEXT,
      action TEXT NOT NULL CHECK (action = 'policy-evidence:read'),
      result TEXT NOT NULL CHECK (result IN ('ok', 'denied', 'invalid-query', 'cursor-expired')),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT
  `)
}

function parseQuery(params) {
  if (!(params instanceof URLSearchParams)) fail(400, 'invalid-query')
  const seen = new Set()
  for (const [key, value] of params) {
    if (seen.has(key) || !queryKeys.has(key) || value === '') {
      fail(400, 'invalid-query')
    }
    seen.add(key)
  }
  const device = params.get('device')
  if (device !== null && !isDeviceId(device)) fail(400, 'invalid-query')
  const module = params.get('module')
  const comparison = params.get('comparison')
  const change = params.get('change')
  if (change !== null) {
    if (!moduleFields.has(module) || comparison !== null || !isPolicyChangeCondition(change)) {
      fail(400, 'invalid-query')
    }
  } else if ((module !== null || comparison !== null) &&
      (!moduleFields.has(module) || !comparisons.has(comparison))) fail(400, 'invalid-query')
  return { device, cursor: params.get('cursor'), module, comparison, change }
}

function projectObservation(observation) {
  if (!observation) return null
  const { version, local, effective, receivedAt } = observation
  return { version, local, effective, receivedAt, different: local !== effective }
}

export function createServicePolicy({ db, readers = [], organizationId, sites, outages, transact, rows, readMany }) {
  const configured = new Map(readers.map(config => {
    const { id, organizationId, siteId, groupId, permission, expiresAt } = config
    return [id, {
      reader: { id, organizationId, siteId, groupId, permission, expiresAt },
      policyChangeFilter: Object.hasOwn(config, 'policyChangeFilter') && config.policyChangeFilter === true,
    }]
  }))
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const insertAudit = db.prepare('INSERT INTO service_policy_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?)')
  const findOutage = db.prepare('SELECT active, generation, last_confirmed_at FROM site_review_outage WHERE site = ?')
  const findPolicyChanges = createPolicyChanges(db, outages)

  function identify(principal) {
    const reader = configured.get(principal?.id)?.reader
    if (reader && typeof reader.expiresAt === 'string' &&
        /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(reader.expiresAt) &&
        reader.organizationId === organizationId && sites.has(reader.siteId) &&
        typeof reader.groupId === 'string' && /^[0-9a-f]{64}$/.test(reader.groupId) && reader.permission === permission &&
        Object.entries(reader).every(([field, value]) => Object.hasOwn(principal, field) && principal[field] === value)) {
      const expires = Date.parse(reader.expiresAt)
      if (Number.isFinite(expires) && new Date(expires).toISOString() === reader.expiresAt) return reader
    }
    return null
  }

  function audit(now, reader, result, count = 0) {
    const { changes } = insertAudit.run(new Date(now).toISOString(), reader?.id ?? null, reader?.organizationId ?? null,
      reader?.siteId ?? null, reader?.groupId ?? null, permission, result, count)
    if (changes !== 1) fail(503, 'unavailable')
  }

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

  function read(reader, params, now) {
    const { device, cursor, module, comparison, change } = parseQuery(params)
    const matching = rows(reader.siteId, device)
      .filter(saved => digest([reader.siteId, saved.group_label]) === reader.groupId)
    const asOf = new Date(now).toISOString()
    const currentOutage = findOutage.get(reader.siteId) ?? null
    const eligible = currentOutage?.active === 1 ? [] : matching.filter(saved =>
      saved.received_at !== null && saved.received_at <= asOf && policyObservationEligible(saved, asOf, outages),
    ).map(saved => saved.id)
    const terminal = readMany(eligible, 'terminal')
    const clipboard = readMany(eligible, 'clipboard.text-image')
    const projected = matching.map(({ id, generation }) => ({
      id, generation,
      terminal: projectObservation(terminal.get(id)),
      clipboard: projectObservation(clipboard.get(id)),
    }))
    const evidence = [reader, device, module, comparison, currentOutage, projected, matching.map(saved => [
      saved.binding, saved.sequence, saved.report_control_revision, saved.report_suspended,
      saved.received_at,
      saved.received_at > asOf ? 'future' : reportState(saved, asOf, outages.get(saved.site)),
    ])]
    let selected
    if (change !== null) {
      const changed = currentOutage?.active === 1
        ? new Set(change === 'incomparable' ? matching.map(saved => saved.id) : [])
        : findPolicyChanges(matching, module, change, asOf)
      selected = projected.filter(row => changed.has(row.id))
      evidence.push(change, selected.map(row => row.id))
    } else {
      selected = module === null ? projected : projected.filter(row => {
        const observation = row[moduleFields.get(module)]
        const state = observation === null ? 'unknown' : observation.different ? 'different' : 'same'
        return state === comparison
      })
    }
    const binding = digest(evidence)
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const items = selected.slice(offset, end)
    let nextCursor = null
    if (end < selected.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return {
      total: selected.length,
      items: change === null ? items : items.map(row => ({ ...row, change: `${module}:${change}` })),
      nextCursor,
    }
  }

  return {
    servicePolicyDenied(principal) {
      transact(() => audit(Date.now(), identify(principal), 'denied'))
    },
    servicePolicy(principal, params) {
      const outcome = transact(() => {
        const now = Date.now()
        const reader = identify(principal)
        if (!reader) {
          audit(now, null, 'denied')
          return { error: 'denied' }
        }
        if (Date.parse(reader.expiresAt) <= now) {
          audit(now, reader, 'denied')
          return { error: 'unauthenticated' }
        }
        if (params instanceof URLSearchParams && params.has('change') &&
            (!configured.get(reader.id).policyChangeFilter ||
             !Object.hasOwn(principal, 'policyChangeFilter') || principal.policyChangeFilter !== true)) {
          audit(now, reader, 'denied')
          return { error: 'denied' }
        }
        let result
        try {
          result = read(reader, params, now)
        } catch (error) {
          if (error.code !== 'invalid-query' && error.code !== 'cursor-expired') throw error
          audit(now, reader, error.code)
          return { error: error.code }
        }
        audit(now, reader, 'ok', result.items.length)
        return { result }
      })
      if (outcome.error === 'unauthenticated') fail(401, outcome.error)
      if (outcome.error) fail(outcome.error === 'denied' ? 403 : 400, outcome.error)
      return outcome.result
    },
  }
}
