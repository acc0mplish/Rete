import { createHash, createHmac, randomBytes, timingSafeEqual } from 'node:crypto'
import { fail, isDeviceId } from './validation.mjs'
import { isOperationId } from './receipts.mjs'
import { projectWatchFields, timeTransition } from './report-watch.mjs'

const permission = 'report-watches:read'
const pageSize = 20
const cursorLifetime = 5 * 60_000
const attentionStates = new Set(['expired', 'interrupted', 'cancelled'])
const watchStates = new Set(['waiting', 'received', ...attentionStates, 'attention'])
const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex')

export function reconcileServiceWatches(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS report_watch_scope (
      operation_id TEXT PRIMARY KEY REFERENCES report_watch(operation_id),
      binding TEXT NOT NULL,
      group_id TEXT NOT NULL
    ) STRICT;
    CREATE INDEX IF NOT EXISTS report_watch_scope_binding ON report_watch_scope(binding);
    CREATE INDEX IF NOT EXISTS report_watch_scope_group ON report_watch_scope(group_id);
    CREATE TRIGGER IF NOT EXISTS revoke_watch_scope_on_assignment_change
    AFTER UPDATE ON assignment
    WHEN OLD.binding IS NOT NEW.binding OR OLD.site IS NOT NEW.site OR
      OLD.generation IS NOT NEW.generation OR OLD."group" IS NOT NEW."group"
    BEGIN
      DELETE FROM report_watch_scope WHERE binding = OLD.binding;
    END;
    CREATE TRIGGER IF NOT EXISTS revoke_watch_scope_on_assignment_removal
    AFTER DELETE ON assignment
    BEGIN
      DELETE FROM report_watch_scope WHERE binding = OLD.binding;
    END;
    CREATE TABLE IF NOT EXISTS service_watch_audit (
      received_at TEXT NOT NULL,
      service_id TEXT,
      organization_id TEXT,
      site_id TEXT,
      group_id TEXT,
      action TEXT NOT NULL CHECK (action = 'report-watches:read'),
      result TEXT NOT NULL CHECK (result IN ('ok', 'denied', 'invalid-query', 'cursor-expired')),
      returned_count INTEGER NOT NULL CHECK (returned_count BETWEEN 0 AND 20)
    ) STRICT
  `)
}

function parseQuery(params) {
  const keys = new Set(['device', 'operationId', 'state', 'cursor'])
  const seen = new Set()
  for (const [key, value] of params) {
    if (seen.has(key) || !keys.has(key) || value === '') {
      fail(400, 'invalid-query')
    }
    seen.add(key)
  }
  const device = params.get('device')
  if (device !== null && !isDeviceId(device)) fail(400, 'invalid-query')
  const operationId = params.get('operationId')
  if (operationId !== null && !isOperationId(operationId)) fail(400, 'invalid-query')
  const state = params.get('state')
  if (state !== null && !watchStates.has(state)) fail(400, 'invalid-query')
  return { device, operationId, state, cursor: params.get('cursor') }
}

export function createServiceWatches({ db, readers = [], organizationId, sites, transact, inScope }) {
  const rows = db.prepare(`
    SELECT w.*, i.fingerprint, a.site, a."group" AS group_label
    FROM report_watch_scope AS s
    JOIN report_watch AS w ON w.operation_id = s.operation_id AND w.binding = s.binding
    JOIN assignment AS a ON a.binding = s.binding AND a.id = w.id AND a.generation = w.generation
    JOIN installation AS i ON i.id = a.id AND i.generation = a.generation AND i.active = 1
    WHERE s.group_id = ? AND a.site = ? AND a."group" IS NOT NULL
      AND (? IS NULL OR w.id = ?) AND (? IS NULL OR w.operation_id = ?)
    ORDER BY w.ordinal DESC
  `)
  const configured = new Map(readers.map(({ id, organizationId, siteId, groupId, permission, expiresAt }) =>
    [id, { id, organizationId, siteId, groupId, permission, expiresAt }]))
  const key = randomBytes(32)
  const sign = payload => createHmac('sha256', key).update(payload).digest()
  const insertAudit = db.prepare('INSERT INTO service_watch_audit VALUES (?, ?, ?, ?, ?, ?, ?, ?)')

  function identify(principal) {
    const reader = configured.get(principal?.id)
    if (reader && reader.organizationId === organizationId && sites.has(reader.siteId) &&
        /^[0-9a-f]{64}$/.test(reader.groupId) && reader.permission === permission &&
        Object.entries(reader).every(([field, value]) => principal[field] === value)) {
      return reader
    }
    return null
  }

  function audit(now, reader, result, count = 0) {
    const { changes } = insertAudit.run(new Date(now).toISOString(), reader?.id ?? null, reader?.organizationId ?? null,
      reader?.siteId ?? null, reader?.groupId ?? null, permission, result, count)
    if (changes !== 1) throw new Error('service watch audit insertion failed')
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
    const { device, operationId, state, cursor } = parseQuery(params)
    const allowed = new Set([reader.siteId])
    const matching = rows.all(reader.groupId, reader.siteId, device, device, operationId, operationId)
      .filter(row => inScope(row, allowed) && digest([row.site, row.group_label]) === reader.groupId)
    const asOf = new Date(now).toISOString()
    const projected = matching.map(row => ({
      id: row.id,
      generation: row.generation,
      ...projectWatchFields(timeTransition(row, asOf) ?? row),
    }))
    const binding = digest(state === null ? [reader, device, operationId, projected]
      : [reader, device, operationId, projected, state])
    const filtered = state === null ? projected : projected.filter(row =>
      state === 'attention' ? attentionStates.has(row.state) : row.state === state)
    const { issuedAt, offset } = cursor === null
      ? { issuedAt: now, offset: 0 }
      : readCursor(cursor, binding, now)
    const end = offset + pageSize
    const items = filtered.slice(offset, end)
    let nextCursor = null
    if (end < filtered.length) {
      const payload = Buffer.from(JSON.stringify([binding, issuedAt, end])).toString('base64url')
      nextCursor = `${payload}.${sign(payload).toString('base64url')}`
    }
    return { total: filtered.length, items, nextCursor }
  }

  return {
    serviceWatchDenied(principal) {
      transact(() => audit(Date.now(), identify(principal), 'denied'))
    },
    serviceWatches(principal, params) {
      const outcome = transact(() => {
        const now = Date.now()
        const reader = identify(principal)
        const expires = Date.parse(reader?.expiresAt)
        if (!Number.isFinite(expires) || new Date(expires).toISOString() !== reader.expiresAt) {
          audit(now, reader, 'denied')
          return { error: 'denied' }
        }
        if (expires <= now) {
          audit(now, reader, 'denied')
          return { error: 'unauthenticated' }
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
