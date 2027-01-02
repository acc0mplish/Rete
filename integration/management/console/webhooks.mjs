// Console webhook subscriptions and a bounded delivery outbox. All functions
// are synchronous and run inside the caller's transaction; no network I/O is
// performed here. Destination URLs and secrets stay server-side.

import { createHash, randomUUID } from 'node:crypto';
import { RequestError } from '../server/http.mjs';

const EVENTS = Object.freeze([
  'connection.requested',
  'connection.approved',
  'connection.revoked',
  'policy.publish',
  'policy.rollback',
  'access.set',
  'jobs.start',
  'jobs.cancel',
]);
const EVENT_SET = new Set(EVENTS);
const STATUSES = new Set(['queued', 'delivering', 'sent', 'failed']);
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const LIST_LIMIT = 50;
const MAX_DESTINATIONS = 50;
const MAX_OUTBOX = 200;
const MAX_HISTORY = 200;
const CLAIM_LEASE_MS = 60_000;
const STEP_UP_MS = 5 * 60_000;
const REPLAY_RETENTION_MS = 24 * 60 * 60 * 1000;
const REQUEST_ID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const FIXED_REASONS = new Set([
  'timeout', 'network-error', 'tls-error', 'dns-error', 'redirect',
  'response-too-large', 'invalid-response', 'transport-error', 'claim-expired',
  'claim-error', 'endpoint-disabled', 'endpoint-deleted', 'destination-changed',
  'unsubscribed', 'queue-full',
]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS console_webhook_state (
  organization_id TEXT PRIMARY KEY,
  version INTEGER NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS console_webhook_endpoints (
  organization_id TEXT NOT NULL,
  destination_id TEXT NOT NULL,
  enabled INTEGER NOT NULL,
  events_json TEXT NOT NULL,
  dest_hash TEXT NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, destination_id)
);
CREATE TABLE IF NOT EXISTS console_webhook_deliveries (
  organization_id TEXT NOT NULL,
  delivery_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  event TEXT NOT NULL,
  status TEXT NOT NULL,
  at INTEGER NOT NULL,
  code INTEGER,
  reason TEXT,
  audit_id TEXT,
  dest_hash TEXT NOT NULL,
  claimed_at INTEGER,
  claim_expires_at INTEGER,
  settled_at INTEGER,
  request_id TEXT,
  request_actor TEXT,
  PRIMARY KEY (organization_id, delivery_id)
);
CREATE INDEX IF NOT EXISTS console_webhook_deliveries_org
  ON console_webhook_deliveries (organization_id, status, at);
CREATE INDEX IF NOT EXISTS console_webhook_deliveries_endpoint
  ON console_webhook_deliveries (organization_id, endpoint_id, status);
CREATE TABLE IF NOT EXISTS console_webhook_destination_state (
  organization_id TEXT PRIMARY KEY,
  fingerprint TEXT NOT NULL,
  updated_at INTEGER NOT NULL
);
CREATE TABLE IF NOT EXISTS console_webhook_test_requests (
  organization_id TEXT NOT NULL,
  actor TEXT NOT NULL,
  request_id TEXT NOT NULL,
  endpoint_id TEXT NOT NULL,
  dest_hash TEXT NOT NULL,
  event TEXT NOT NULL,
  version INTEGER NOT NULL,
  delivery_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, actor, request_id)
);
CREATE INDEX IF NOT EXISTS console_webhook_test_requests_org
  ON console_webhook_test_requests (organization_id, created_at);
`;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  return isPlainObject(value) && Object.keys(value).length === keys.length &&
    keys.every(key => Object.hasOwn(value, key));
}

function database(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  return db;
}

function atomic(db, name, callback) {
  db.exec(`SAVEPOINT ${name}`);
  try {
    const result = callback();
    db.exec(`RELEASE ${name}`);
    return result;
  } catch (error) {
    try {
      db.exec(`ROLLBACK TO ${name}`);
    } catch {
      // Preserve the original failure.
    }
    try {
      db.exec(`RELEASE ${name}`);
    } catch {
      // Preserve the original failure.
    }
    throw error;
  }
}

function ensureSchema(db) {
  const conn = database(db);
  conn.exec(SCHEMA);
  const columns = new Set(
    conn.prepare(
      "SELECT name FROM pragma_table_info('console_webhook_deliveries')",
    ).all().map(row => row.name),
  );
  if (!columns.has('request_id')) {
    conn.exec('ALTER TABLE console_webhook_deliveries ADD COLUMN request_id TEXT');
  }
  if (!columns.has('request_actor')) {
    conn.exec('ALTER TABLE console_webhook_deliveries ADD COLUMN request_actor TEXT');
  }
  conn.exec(`
    CREATE INDEX IF NOT EXISTS console_webhook_deliveries_request
      ON console_webhook_deliveries (organization_id, request_actor, request_id);
  `);
}

function timestamp(value) {
  if (!Number.isSafeInteger(value) || value < 0) {
    throw new RequestError(400, 'invalid-time');
  }
  return value;
}

function organizationFrom(config) {
  const id = config?.organization?.id;
  if (typeof id !== 'string' || id.length < 1 || id.length > 128) {
    throw new RequestError(400, 'invalid-config');
  }
  return id;
}

function actorFrom(ctx) {
  const actor = ctx?.actorKey;
  if (typeof actor !== 'string' || actor.length < 1 || actor.length > 256) {
    throw new RequestError(401, 'unauthenticated');
  }
  return actor;
}

function stale() {
  return new RequestError(409, 'stale-version');
}

function invalidPayload() {
  return new RequestError(400, 'invalid-payload');
}

function destinationHash(id, url, secret) {
  return createHash('sha256')
    .update(JSON.stringify([id, url, secret ?? null]))
    .digest('hex');
}

export function parseHttpsUrl(raw) {
  if (typeof raw !== 'string' || raw.length === 0 || raw.length > 2048) return null;
  if (/[\u0000-\u0020\u007f]/.test(raw) || raw.includes('\\')) return null;
  if (!/^https:\/\//i.test(raw) || raw.includes('?') || raw.includes('#')) return null;
  const authority = raw.slice('https://'.length).split('/', 1)[0];
  if (authority.length === 0 || authority.includes('@')) return null;
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'https:' || !parsed.hostname) return null;
  if (parsed.username !== '' || parsed.password !== '') return null;
  if (parsed.search !== '' || parsed.hash !== '') return null;
  return { url: raw, host: parsed.host };
}

function parseDestination(raw) {
  if (!isPlainObject(raw)) return null;
  const keys = Object.keys(raw);
  if (!keys.every(key => ['id', 'label', 'url', 'secret'].includes(key))) return null;
  if (!Object.hasOwn(raw, 'id') || !Object.hasOwn(raw, 'label') ||
      !Object.hasOwn(raw, 'url')) return null;
  if (typeof raw.id !== 'string' || !ID_PATTERN.test(raw.id)) return null;
  if (typeof raw.label !== 'string') return null;
  const label = raw.label.trim();
  if (label.length < 1 || label.length > 128 || /[\u0000-\u001f\u007f]/.test(label)) return null;
  const parsedUrl = parseHttpsUrl(raw.url);
  if (parsedUrl === null) return null;
  let secret;
  if (Object.hasOwn(raw, 'secret') && raw.secret !== null && raw.secret !== '') {
    if (typeof raw.secret !== 'string' || raw.secret.length > 1024 ||
        /[\u0000-\u001f\u007f]/.test(raw.secret)) return null;
    secret = raw.secret;
  }
  const destination = {
    id: raw.id,
    label,
    url: parsedUrl.url,
    masked: parsedUrl.host,
    hash: destinationHash(raw.id, parsedUrl.url, secret),
  };
  if (secret !== undefined) destination.secret = secret;
  return destination;
}

function loadDestinations() {
  const raw = process.env.RETE_CONSOLE_WEBHOOKS_JSON;
  if (typeof raw !== 'string' || raw.trim() === '') {
    return { configured: false, list: [], byId: new Map() };
  }
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return { configured: false, list: [], byId: new Map() };
  }
  if (!Array.isArray(parsed) || parsed.length === 0 || parsed.length > MAX_DESTINATIONS) {
    return { configured: false, list: [], byId: new Map() };
  }
  const list = [];
  const byId = new Map();
  for (const item of parsed) {
    const destination = parseDestination(item);
    if (destination === null || byId.has(destination.id)) {
      return { configured: false, list: [], byId: new Map() };
    }
    byId.set(destination.id, destination);
    list.push(destination);
  }
  return { configured: true, list, byId };
}

function destinationFingerprint(env) {
  const snapshot = env.configured
    ? env.list.map(item => [item.id, item.label, item.url, item.secret ?? null, item.hash])
    : null;
  return createHash('sha256').update(JSON.stringify(snapshot)).digest('hex');
}

function parseEvents(value) {
  if (!Array.isArray(value) || value.length > EVENTS.length) throw invalidPayload();
  const seen = new Set();
  for (const event of value) {
    if (typeof event !== 'string' || !EVENT_SET.has(event) || seen.has(event)) {
      throw invalidPayload();
    }
    seen.add(event);
  }
  return EVENTS.filter(event => seen.has(event));
}

function storedEvents(value) {
  let parsed;
  try {
    parsed = JSON.parse(value);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!Array.isArray(parsed) || parsed.length > EVENTS.length) {
    throw new RequestError(503, 'unavailable');
  }
  const seen = new Set();
  for (const event of parsed) {
    if (typeof event !== 'string' || !EVENT_SET.has(event) || seen.has(event)) {
      throw new RequestError(503, 'unavailable');
    }
    seen.add(event);
  }
  return EVENTS.filter(event => seen.has(event));
}

function parseVersion(value) {
  if (!Number.isSafeInteger(value) || value < 0) throw invalidPayload();
  return value;
}

function currentVersion(db, organization) {
  const row = db.prepare(
    'SELECT version FROM console_webhook_state WHERE organization_id = ?',
  ).get(organization);
  if (row === undefined) return 0;
  const version = Number(row.version);
  if (!Number.isSafeInteger(version) || version < 0) {
    throw new RequestError(503, 'unavailable');
  }
  return version;
}

function incrementVersion(db, organization, expected, now) {
  const next = expected + 1;
  if (!Number.isSafeInteger(next)) throw new RequestError(503, 'unavailable');
  const row = db.prepare(
    'SELECT version FROM console_webhook_state WHERE organization_id = ?',
  ).get(organization);
  if (row === undefined) {
    if (expected !== 0) throw stale();
    const inserted = db.prepare(`
      INSERT INTO console_webhook_state (organization_id, version, updated_at)
      VALUES (?, 1, ?)
    `).run(organization, now);
    if (inserted.changes !== 1) throw new RequestError(503, 'unavailable');
    return 1;
  }
  const current = Number(row.version);
  if (!Number.isSafeInteger(current) || current < 0) {
    throw new RequestError(503, 'unavailable');
  }
  if (current !== expected) throw stale();
  const result = db.prepare(`
    UPDATE console_webhook_state SET version = ?, updated_at = ?
    WHERE organization_id = ? AND version = ?
  `).run(next, now, organization, expected);
  if (result.changes !== 1) throw new RequestError(503, 'unavailable');
  const stored = db.prepare(
    'SELECT version FROM console_webhook_state WHERE organization_id = ?',
  ).get(organization);
  if (stored === undefined || Number(stored.version) !== next) {
    throw new RequestError(503, 'unavailable');
  }
  return next;
}

function failChangedQueued(db, organization, env, now, audit) {
  const rows = db.prepare(`
    SELECT d.delivery_id, d.endpoint_id, d.dest_hash,
           e.destination_id AS endpoint_id_seen,
           e.dest_hash AS endpoint_dest_hash
    FROM console_webhook_deliveries d
    LEFT JOIN console_webhook_endpoints e
      ON e.organization_id = d.organization_id AND e.destination_id = d.endpoint_id
    WHERE d.organization_id = ? AND d.status = 'queued'
    ORDER BY d.at ASC, d.rowid ASC
  `).all(organization);
  for (const row of rows) {
    const destination = env.byId.get(row.endpoint_id);
    if (destination === undefined ||
        typeof row.dest_hash !== 'string' || row.dest_hash !== destination.hash ||
        (row.endpoint_id_seen !== null && row.endpoint_id_seen !== undefined &&
         row.endpoint_dest_hash !== destination.hash)) {
      failDelivery(db, organization, row.delivery_id, now, 'destination-changed',
        audit, 'queued');
    }
  }
}

function synchronizeDestinations(db, organization, env, now, audit) {
  const buffer = auditBuffer(audit);
  const result = atomic(db, 'rete_webhook_sync', () => {
    const fingerprint = destinationFingerprint(env);
    const row = db.prepare(`
      SELECT fingerprint FROM console_webhook_destination_state WHERE organization_id = ?
    `).get(organization);
    if (row !== undefined) {
      if (typeof row.fingerprint !== 'string') throw new RequestError(503, 'unavailable');
      if (row.fingerprint === fingerprint) {
        failChangedQueued(db, organization, env, now, buffer.audit);
        return false;
      }
    }
    let bump = false;
    if (row !== undefined) {
      bump = true;
    } else {
      const state = db.prepare(
        'SELECT version FROM console_webhook_state WHERE organization_id = ?',
      ).get(organization);
      const endpoints = db.prepare(`
        SELECT COUNT(*) AS count FROM console_webhook_endpoints WHERE organization_id = ?
      `).get(organization);
      const count = Number(endpoints.count);
      if (!Number.isSafeInteger(count)) throw new RequestError(503, 'unavailable');
      bump = state !== undefined || count > 0;
    }
    if (bump) {
      incrementVersion(db, organization, currentVersion(db, organization), now);
    }
    if (row !== undefined) {
      const updated = db.prepare(`
        UPDATE console_webhook_destination_state
        SET fingerprint = ?, updated_at = ?
        WHERE organization_id = ?
      `).run(fingerprint, now, organization);
      if (updated.changes !== 1) throw new RequestError(503, 'unavailable');
    } else {
      const inserted = db.prepare(`
        INSERT INTO console_webhook_destination_state
          (organization_id, fingerprint, updated_at)
        VALUES (?, ?, ?)
      `).run(organization, fingerprint, now);
      if (inserted.changes !== 1) throw new RequestError(503, 'unavailable');
    }
    const stored = db.prepare(`
      SELECT fingerprint FROM console_webhook_destination_state WHERE organization_id = ?
    `).get(organization);
    if (stored === undefined || stored.fingerprint !== fingerprint) {
      throw new RequestError(503, 'unavailable');
    }
    failChangedQueued(db, organization, env, now, buffer.audit);
    return bump;
  });
  buffer.flush();
  return result;
}

function loadEndpoint(db, organization, destinationId) {
  return db.prepare(`
    SELECT destination_id, enabled, events_json, dest_hash, updated_at
    FROM console_webhook_endpoints
    WHERE organization_id = ? AND destination_id = ?
  `).get(organization, destinationId);
}

function loadDelivery(db, organization, deliveryId) {
  return db.prepare(`
    SELECT * FROM console_webhook_deliveries
    WHERE organization_id = ? AND delivery_id = ?
  `).get(organization, deliveryId);
}

function deliveryView(row, env) {
  if (!row || !STATUSES.has(row.status)) throw new RequestError(503, 'unavailable');
  const at = Number(row.at);
  if (!Number.isSafeInteger(at) || at < 0) throw new RequestError(503, 'unavailable');
  let code = null;
  if (row.code !== null && row.code !== undefined) {
    code = Number(row.code);
    if (!Number.isSafeInteger(code)) throw new RequestError(503, 'unavailable');
  }
  const reason = row.reason ?? null;
  if (reason !== null && typeof reason !== 'string') {
    throw new RequestError(503, 'unavailable');
  }
  const destination = env?.byId instanceof Map ? env.byId.get(row.endpoint_id) : undefined;
  const test = typeof row.audit_id === 'string' && row.audit_id.startsWith('test:');
  const destinationChanged = destination === undefined || row.dest_hash !== destination.hash;
  return {
    id: row.delivery_id,
    endpoint: row.endpoint_id,
    event: row.event,
    status: row.status,
    at,
    code,
    reason,
    test,
    destinationChanged,
  };
}

function listView(db, organization, env, now) {
  pruneHistory(db, organization, now);
  const version = currentVersion(db, organization);
  const destinations = env.configured
    ? env.list.map(item => ({ id: item.id, label: item.label, masked: item.masked }))
    : [];
  const endpoints = [];
  const rows = db.prepare(`
    SELECT destination_id, enabled, events_json, dest_hash, updated_at
    FROM console_webhook_endpoints WHERE organization_id = ?
  `).all(organization);
  const byId = new Map(rows.map(row => [row.destination_id, row]));
  const orderedIds = [
    ...env.list.map(item => item.id),
    ...rows.map(row => row.destination_id).filter(id => !env.byId.has(id)),
  ];
  for (const id of orderedIds) {
    const row = byId.get(id);
    if (!row) continue;
    const destination = env.byId.get(id);
    const enabled = Number(row.enabled);
    const updatedAt = Number(row.updated_at);
    if ((enabled !== 0 && enabled !== 1) ||
        !Number.isSafeInteger(updatedAt) || updatedAt < 0) {
      throw new RequestError(503, 'unavailable');
    }
    const requiresSave = destination === undefined || row.dest_hash !== destination.hash;
    const view = {
      id,
      label: destination?.label ?? id,
      masked: destination?.masked ?? '',
      enabled: enabled === 1 && !requiresSave,
      events: storedEvents(row.events_json),
      updatedAt,
    };
    if (requiresSave) view.requiresSave = true;
    if (enabled === 1 && !view.enabled) view.reason = 'destination-changed';
    endpoints.push(view);
  }
  const deliveries = db.prepare(`
    SELECT * FROM console_webhook_deliveries
    WHERE organization_id = ?
    ORDER BY at DESC, rowid DESC LIMIT ?
  `).all(organization, LIST_LIMIT).map(row => deliveryView(row, env));
  return {
    version,
    destinations,
    events: [...EVENTS],
    endpoints,
    deliveries,
  };
}

function emitAudit(ctx, event, target, summary) {
  if (typeof ctx?.audit === 'function') ctx.audit(event, target, summary);
}

function auditBuffer(audit) {
  const entries = [];
  const active = typeof audit === 'function';
  return {
    audit(event, target, summary) {
      if (active) entries.push([event, target, summary]);
    },
    flush() {
      if (!active) return;
      for (const [event, target, summary] of entries) {
        audit(event, target, summary);
      }
      entries.length = 0;
    },
  };
}

function stepUpFresh(ctx, now, actorKey, organization) {
  let raw = ctx?.stepUp;
  if (typeof raw === 'function') {
    try {
      raw = raw();
    } catch {
      return false;
    }
  }
  if (!isPlainObject(raw) || raw.verified !== true) return false;
  const expiresAt = raw.expiresAt;
  if (!Number.isSafeInteger(expiresAt)) return false;
  if (expiresAt <= now || expiresAt > now + STEP_UP_MS) return false;
  if (raw.admin !== undefined && raw.admin !== true) return false;
  const actor = raw.actorKey ?? raw.actor_key ?? raw.actor;
  if (actor !== undefined && actor !== actorKey) return false;
  const org = raw.organizationId ?? raw.organization_id ??
    (typeof raw.organization === 'string' ? raw.organization : raw.organization?.id);
  if (org !== undefined && org !== organization) return false;
  return true;
}

function invalidateQueued(
  db,
  organization,
  endpointId,
  now,
  reason,
  audit,
  keepEvents = null,
  keepDestHash = null,
) {
  const rows = db.prepare(`
    SELECT delivery_id, event, dest_hash FROM console_webhook_deliveries
    WHERE organization_id = ? AND endpoint_id = ? AND status = 'queued'
  `).all(organization, endpointId);
  for (const row of rows) {
    if (keepEvents !== null && keepEvents.has(row.event)) continue;
    if (keepDestHash !== null && row.dest_hash === keepDestHash) continue;
    failDelivery(db, organization, row.delivery_id, now, reason, audit, 'queued');
  }
}

function pruneTestRequests(db, organization, now) {
  if (!Number.isSafeInteger(now)) return;
  db.prepare(`
    DELETE FROM console_webhook_test_requests
    WHERE organization_id = ? AND created_at < ?
  `).run(organization, now - REPLAY_RETENTION_MS);
}

function pruneHistory(db, organization, now) {
  const old = db.prepare(`
    SELECT delivery_id FROM console_webhook_deliveries
    WHERE organization_id = ? AND status IN ('sent', 'failed')
    ORDER BY COALESCE(settled_at, at) DESC, rowid DESC LIMIT -1 OFFSET ?
  `).all(organization, MAX_HISTORY);
  const remove = db.prepare(`
    DELETE FROM console_webhook_deliveries
    WHERE organization_id = ? AND delivery_id = ? AND status IN ('sent', 'failed')
  `);
  for (const row of old) remove.run(organization, row.delivery_id);
  pruneTestRequests(db, organization, now);
}

function pendingDeliveryCount(db, organization) {
  const pending = db.prepare(`
    SELECT COUNT(*) AS count FROM console_webhook_deliveries
    WHERE organization_id = ? AND status IN ('queued', 'delivering')
  `).get(organization);
  const count = Number(pending.count);
  if (!Number.isSafeInteger(count)) throw new RequestError(503, 'unavailable');
  return count;
}

function insertDelivery(
  db,
  organization,
  {
    endpointId, event, auditId, auditIdFor, at, destHash, env,
    requestId = null, requestActor = null,
  },
) {
  if (pendingDeliveryCount(db, organization) >= MAX_OUTBOX) return null;
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const uuid = randomUUID();
    const deliveryId = `wh_${uuid}`;
    const existing = db.prepare(`
      SELECT 1 AS found FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get(organization, deliveryId);
    if (existing) continue;
    const storedAuditId = typeof auditIdFor === 'function' ? auditIdFor(uuid) : auditId;
    const inserted = db.prepare(`
      INSERT INTO console_webhook_deliveries
        (organization_id, delivery_id, endpoint_id, event, status, at, code, reason,
         audit_id, dest_hash, claimed_at, claim_expires_at, settled_at,
         request_id, request_actor)
      VALUES (?, ?, ?, ?, 'queued', ?, NULL, NULL, ?, ?, NULL, NULL, NULL, ?, ?)
    `).run(organization, deliveryId, endpointId, event, at, storedAuditId, destHash,
      requestId, requestActor);
    if (inserted.changes !== 1) throw new RequestError(503, 'unavailable');
    const row = loadDelivery(db, organization, deliveryId);
    pruneHistory(db, organization, at);
    return deliveryView(row, env);
  }
  throw new RequestError(503, 'unavailable');
}

function insertFailedReceipt(
  db,
  organization,
  { endpointId, event, auditId, at, destHash, reason },
) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const uuid = randomUUID();
    const deliveryId = `wh_${uuid}`;
    const existing = db.prepare(`
      SELECT 1 AS found FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get(organization, deliveryId);
    if (existing) continue;
    const inserted = db.prepare(`
      INSERT INTO console_webhook_deliveries
        (organization_id, delivery_id, endpoint_id, event, status, at, code, reason,
         audit_id, dest_hash, claimed_at, claim_expires_at, settled_at,
         request_id, request_actor)
      VALUES (?, ?, ?, ?, 'failed', ?, NULL, ?, ?, ?, NULL, NULL, ?, NULL, NULL)
    `).run(organization, deliveryId, endpointId, event, at, reason, auditId, destHash, at);
    if (inserted.changes !== 1) throw new RequestError(503, 'unavailable');
    const row = loadDelivery(db, organization, deliveryId);
    pruneHistory(db, organization, at);
    return row;
  }
  throw new RequestError(503, 'unavailable');
}

function failDelivery(db, organization, deliveryId, now, reason, audit, fromStatus) {
  const result = db.prepare(`
    UPDATE console_webhook_deliveries
    SET status = 'failed', code = NULL, reason = ?, settled_at = ?, claim_expires_at = NULL
    WHERE organization_id = ? AND delivery_id = ? AND status = ?
  `).run(reason, now, organization, deliveryId, fromStatus);
  if (result.changes !== 1) throw new RequestError(503, 'unavailable');
  const row = loadDelivery(db, organization, deliveryId);
  if (!row || row.status !== 'failed' || row.reason !== reason ||
      row.settled_at !== now || row.code !== null ||
      row.claim_expires_at !== null) {
    throw new RequestError(503, 'unavailable');
  }
  auditReceipt(audit, row);
  return row;
}

function normalizeReason(value) {
  if (typeof value !== 'string') return 'transport-error';
  const key = value.trim().toLowerCase();
  const aliases = new Map([
    ['timed-out', 'timeout'],
    ['network', 'network-error'],
    ['connection-error', 'network-error'],
    ['econnreset', 'network-error'],
    ['econnrefused', 'network-error'],
    ['tls', 'tls-error'],
    ['certificate-error', 'tls-error'],
    ['dns', 'dns-error'],
    ['redirect-not-allowed', 'redirect'],
    ['too-large', 'response-too-large'],
    ['error', 'transport-error'],
  ]);
  const mapped = aliases.get(key) ?? key;
  return FIXED_REASONS.has(mapped) ? mapped : 'transport-error';
}

function auditReceipt(audit, row) {
  if (typeof audit !== 'function' || !row) return;
  const event = row.status === 'sent' ? 'webhook.sent' : 'webhook.failed';
  const summary = `delivery=${row.delivery_id} endpoint=${row.endpoint_id} ` +
    `event=${row.event} status=${row.status} code=${row.code ?? 'none'} ` +
    `reason=${row.reason ?? 'none'}`;
  audit(event, row.endpoint_id, summary);
}

function parseListPayload(payload) {
  if (payload === undefined) return;
  if (!hasExactKeys(payload, [])) throw invalidPayload();
}

function saveAction(ctx, payload, organization, now, env) {
  if (!hasExactKeys(payload, ['id', 'version', 'enabled', 'events'])) {
    throw invalidPayload();
  }
  if (typeof payload.id !== 'string' || !ID_PATTERN.test(payload.id)) {
    throw invalidPayload();
  }
  const version = parseVersion(payload.version);
  if (typeof payload.enabled !== 'boolean') throw invalidPayload();
  const events = parseEvents(payload.events);
  actorFrom(ctx);
  synchronizeDestinations(ctx.db, organization, env, now, ctx.audit);
  if (currentVersion(ctx.db, organization) !== version) throw stale();
  if (!env.configured) throw new RequestError(503, 'unavailable');
  const destination = env.byId.get(payload.id);
  if (!destination) throw new RequestError(404, 'not-found');
  const existing = loadEndpoint(ctx.db, organization, destination.id);
  const buffer = auditBuffer(ctx.audit);
  atomic(ctx.db, 'rete_webhook_save', () => {
    incrementVersion(ctx.db, organization, version, now);
    if (existing) {
      const updated = ctx.db.prepare(`
        UPDATE console_webhook_endpoints
        SET enabled = ?, events_json = ?, dest_hash = ?, updated_at = ?
        WHERE organization_id = ? AND destination_id = ?
      `).run(payload.enabled ? 1 : 0, JSON.stringify(events), destination.hash, now,
        organization, destination.id);
      if (updated.changes !== 1) throw new RequestError(503, 'unavailable');
    } else {
      const inserted = ctx.db.prepare(`
        INSERT INTO console_webhook_endpoints
          (organization_id, destination_id, enabled, events_json, dest_hash, updated_at)
        VALUES (?, ?, ?, ?, ?, ?)
      `).run(organization, destination.id, payload.enabled ? 1 : 0,
        JSON.stringify(events), destination.hash, now);
      if (inserted.changes !== 1) throw new RequestError(503, 'unavailable');
    }
    if (existing) {
      if (existing.dest_hash !== destination.hash) {
        invalidateQueued(ctx.db, organization, destination.id, now, 'destination-changed',
          buffer.audit, null, destination.hash);
      }
      if (!payload.enabled) {
        invalidateQueued(ctx.db, organization, destination.id, now, 'endpoint-disabled',
          buffer.audit);
      } else {
        invalidateQueued(ctx.db, organization, destination.id, now, 'unsubscribed',
          buffer.audit, new Set(events));
      }
    }
    pruneHistory(ctx.db, organization, now);
    emitAudit({ audit: buffer.audit }, 'webhook.save', destination.id,
      `webhook ${destination.id} ${payload.enabled ? 'enabled' : 'disabled'} ` +
      `events=${events.length > 0 ? events.join(',') : 'none'}`);
  });
  const view = listView(ctx.db, organization, env, now);
  buffer.flush();
  return view;
}

function deleteAction(ctx, payload, organization, now, env) {
  if (!hasExactKeys(payload, ['id', 'version'])) throw invalidPayload();
  if (typeof payload.id !== 'string' || !ID_PATTERN.test(payload.id)) {
    throw invalidPayload();
  }
  const version = parseVersion(payload.version);
  actorFrom(ctx);
  synchronizeDestinations(ctx.db, organization, env, now, ctx.audit);
  if (currentVersion(ctx.db, organization) !== version) throw stale();
  const existing = loadEndpoint(ctx.db, organization, payload.id);
  if (!existing) {
    if (!env.configured) throw new RequestError(503, 'unavailable');
    throw new RequestError(404, 'not-found');
  }
  const buffer = auditBuffer(ctx.audit);
  atomic(ctx.db, 'rete_webhook_delete', () => {
    incrementVersion(ctx.db, organization, version, now);
    const removed = ctx.db.prepare(`
      DELETE FROM console_webhook_endpoints
      WHERE organization_id = ? AND destination_id = ?
    `).run(organization, payload.id);
    if (removed.changes !== 1) throw new RequestError(503, 'unavailable');
    invalidateQueued(ctx.db, organization, payload.id, now, 'endpoint-deleted',
      buffer.audit);
    pruneHistory(ctx.db, organization, now);
    emitAudit({ audit: buffer.audit }, 'webhook.delete', payload.id,
      `webhook ${payload.id} deleted`);
  });
  const view = listView(ctx.db, organization, env, now);
  buffer.flush();
  return view;
}

function loadTestRequest(db, organization, actor, requestId) {
  return db.prepare(`
    SELECT * FROM console_webhook_test_requests
    WHERE organization_id = ? AND actor = ? AND request_id = ?
  `).get(organization, actor, requestId);
}

function deliveryForRequest(db, organization, actor, requestId) {
  return db.prepare(`
    SELECT delivery_id FROM console_webhook_deliveries
    WHERE organization_id = ? AND request_actor = ? AND request_id = ?
    ORDER BY rowid ASC LIMIT 1
  `).get(organization, actor, requestId);
}

function testAction(ctx, payload, organization, now, env) {
  if (!hasExactKeys(payload, ['id', 'version', 'event', 'confirmed', 'requestId'])) {
    throw invalidPayload();
  }
  if (typeof payload.id !== 'string' || !ID_PATTERN.test(payload.id)) {
    throw invalidPayload();
  }
  const version = parseVersion(payload.version);
  if (typeof payload.event !== 'string' || !EVENT_SET.has(payload.event)) {
    throw invalidPayload();
  }
  if (payload.confirmed !== true) throw invalidPayload();
  if (typeof payload.requestId !== 'string' || !REQUEST_ID.test(payload.requestId)) {
    throw invalidPayload();
  }
  const actor = actorFrom(ctx);
  synchronizeDestinations(ctx.db, organization, env, now, ctx.audit);
  if (currentVersion(ctx.db, organization) !== version) throw stale();
  if (!env.configured) throw new RequestError(503, 'unavailable');
  const destination = env.byId.get(payload.id);
  if (!destination) throw new RequestError(404, 'not-found');
  if (!stepUpFresh(ctx, now, actor, organization)) {
    throw new RequestError(403, 'fresh-mfa-required');
  }
  const marker = loadTestRequest(ctx.db, organization, actor, payload.requestId);
  if (marker) {
    const boundVersion = Number(marker.version);
    if (!Number.isSafeInteger(boundVersion) || boundVersion < 0) {
      throw new RequestError(503, 'unavailable');
    }
    if (marker.endpoint_id !== destination.id ||
        marker.dest_hash !== destination.hash ||
        marker.event !== payload.event ||
        boundVersion !== version) {
      throw new RequestError(409, 'request-mismatch');
    }
    const createdAt = Number(marker.created_at);
    if (!Number.isSafeInteger(createdAt) || createdAt < 0) {
      throw new RequestError(503, 'unavailable');
    }
    if (now - createdAt > REPLAY_RETENTION_MS) {
      throw new RequestError(409, 'request-expired');
    }
    const row = loadDelivery(ctx.db, organization, marker.delivery_id);
    if (!row) throw new RequestError(409, 'request-retired');
    return { ...listView(ctx.db, organization, env, now), receipt: deliveryView(row, env) };
  }
  if (deliveryForRequest(ctx.db, organization, actor, payload.requestId)) {
    throw new RequestError(409, 'request-retired');
  }
  const endpoint = loadEndpoint(ctx.db, organization, destination.id);
  if (!endpoint) throw new RequestError(409, 'not-subscribed');
  const events = storedEvents(endpoint.events_json);
  if (Number(endpoint.enabled) !== 1 || endpoint.dest_hash !== destination.hash ||
      !events.includes(payload.event)) {
    throw new RequestError(409, 'not-subscribed');
  }
  if (pendingDeliveryCount(ctx.db, organization) >= MAX_OUTBOX) {
    throw new RequestError(409, 'queue-full');
  }
  let receipt;
  const buffer = auditBuffer(ctx.audit);
  atomic(ctx.db, 'rete_webhook_test', () => {
    receipt = insertDelivery(ctx.db, organization, {
      endpointId: destination.id,
      event: payload.event,
      auditIdFor: uuid => `test:${uuid}`,
      at: now,
      destHash: destination.hash,
      env,
      requestId: payload.requestId,
      requestActor: actor,
    });
    if (receipt === null) throw new RequestError(409, 'queue-full');
    const marked = ctx.db.prepare(`
      INSERT INTO console_webhook_test_requests
        (organization_id, actor, request_id, endpoint_id, dest_hash, event, version,
         delivery_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(organization, actor, payload.requestId, destination.id, destination.hash,
      payload.event, version, receipt.id, now);
    if (marked.changes !== 1) throw new RequestError(503, 'unavailable');
    const uuid = receipt.id.replace(/^wh_/, '');
    emitAudit({ audit: buffer.audit }, 'webhook.test', receipt.id,
      `webhook ${destination.id} test queued ${payload.event} delivery=${receipt.id} ` +
      `uuid=${uuid}`);
  });
  const view = { ...listView(ctx.db, organization, env, now), receipt };
  buffer.flush();
  return view;
}

export function webhooks(ctx, action, payload) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new RequestError(503, 'unavailable');
  }
  if (typeof ctx.requireAdmin === 'function') ctx.requireAdmin();
  if (ctx.admin !== true) throw new RequestError(403, 'forbidden');
  const organization = organizationFrom(ctx.config);
  const now = timestamp(ctx.now);
  const db = database(ctx.db);
  ensureSchema(db);
  const env = loadDestinations();
  switch (action) {
    case 'webhook.list':
      parseListPayload(payload);
      synchronizeDestinations(db, organization, env, now, ctx.audit);
      return listView(db, organization, env, now);
    case 'webhook.save':
      return saveAction(ctx, payload, organization, now, env);
    case 'webhook.delete':
      return deleteAction(ctx, payload, organization, now, env);
    case 'webhook.test':
      return testAction(ctx, payload, organization, now, env);
    default:
      throw new RequestError(404, 'unknown-action');
  }
}

export function enqueueWebhook({ db, config, now, event, auditId, audit } = {}) {
  if (!EVENT_SET.has(event)) return [];
  const env = loadDestinations();
  const organization = organizationFrom(config);
  const at = timestamp(now);
  const conn = database(db);
  ensureSchema(conn);
  synchronizeDestinations(conn, organization, env, at, audit);
  pruneHistory(conn, organization, at);
  if (!env.configured) return [];
  let normalizedAudit = null;
  if (auditId !== null && auditId !== undefined) {
    if (typeof auditId === 'string' && auditId.length > 0 && auditId.length <= 256 &&
        !/[\u0000-\u001f\u007f]/.test(auditId)) {
      normalizedAudit = auditId;
    } else if (Number.isSafeInteger(auditId) && auditId >= 0) {
      normalizedAudit = String(auditId);
    } else {
      return [];
    }
  }
  const created = [];
  const buffer = auditBuffer(audit);
  atomic(conn, 'rete_webhook_enqueue', () => {
    for (const destination of env.list) {
      const endpoint = loadEndpoint(conn, organization, destination.id);
      if (!endpoint || Number(endpoint.enabled) !== 1 ||
          endpoint.dest_hash !== destination.hash) {
        continue;
      }
      const events = storedEvents(endpoint.events_json);
      if (!events.includes(event)) continue;
      const delivery = insertDelivery(conn, organization, {
        endpointId: destination.id,
        event,
        auditId: normalizedAudit,
        at,
        destHash: destination.hash,
        env,
      });
      if (delivery === null) {
        const failed = insertFailedReceipt(conn, organization, {
          endpointId: destination.id,
          event,
          auditId: normalizedAudit,
          at,
          destHash: destination.hash,
          reason: 'queue-full',
        });
        auditReceipt(buffer.audit, failed);
        created.push(deliveryView(failed, env));
        continue;
      }
      created.push(delivery);
    }
  });
  buffer.flush();
  return created;
}

export function claimWebhook({ db, config, now, audit } = {}) {
  const env = loadDestinations();
  const organization = organizationFrom(config);
  const at = timestamp(now);
  const conn = database(db);
  ensureSchema(conn);
  synchronizeDestinations(conn, organization, env, at, audit);
  const buffer = auditBuffer(audit);
  let claimed = null;
  atomic(conn, 'rete_webhook_claim', () => {
    const expired = conn.prepare(`
      SELECT delivery_id FROM console_webhook_deliveries
      WHERE organization_id = ? AND status = 'delivering'
        AND (claim_expires_at IS NULL OR claim_expires_at <= ?)
      ORDER BY at ASC, rowid ASC
    `).all(organization, at);
    for (const row of expired) {
      failDelivery(conn, organization, row.delivery_id, at, 'claim-expired',
        buffer.audit, 'delivering');
    }
    const active = conn.prepare(`
      SELECT delivery_id, endpoint_id, dest_hash FROM console_webhook_deliveries
      WHERE organization_id = ? AND status = 'delivering'
        AND claim_expires_at IS NOT NULL AND claim_expires_at > ?
      ORDER BY at ASC, rowid ASC
    `).all(organization, at);
    for (const row of active) {
      const endpoint = loadEndpoint(conn, organization, row.endpoint_id);
      const destination = env.byId.get(row.endpoint_id);
      if (!endpoint) {
        failDelivery(conn, organization, row.delivery_id, at, 'endpoint-deleted',
          buffer.audit, 'delivering');
      } else if (!destination || endpoint.dest_hash !== destination.hash ||
          row.dest_hash !== destination.hash) {
        failDelivery(conn, organization, row.delivery_id, at, 'destination-changed',
          buffer.audit, 'delivering');
      }
    }
    const rows = conn.prepare(`
      SELECT * FROM console_webhook_deliveries
      WHERE organization_id = ? AND status = 'queued'
      ORDER BY at ASC, rowid ASC LIMIT ?
    `).all(organization, MAX_OUTBOX);
    for (const row of rows) {
      const endpoint = loadEndpoint(conn, organization, row.endpoint_id);
      if (!endpoint) {
        failDelivery(conn, organization, row.delivery_id, at, 'endpoint-deleted',
          buffer.audit, 'queued');
        continue;
      }
      const destination = env.byId.get(row.endpoint_id);
      if (!destination) {
        failDelivery(conn, organization, row.delivery_id, at, 'destination-changed',
          buffer.audit, 'queued');
        continue;
      }
      if (Number(endpoint.enabled) !== 1) {
        failDelivery(conn, organization, row.delivery_id, at, 'endpoint-disabled',
          buffer.audit, 'queued');
        continue;
      }
      if (endpoint.dest_hash !== destination.hash) {
        failDelivery(conn, organization, row.delivery_id, at, 'destination-changed',
          buffer.audit, 'queued');
        continue;
      }
      let events;
      try {
        events = storedEvents(endpoint.events_json);
      } catch {
        failDelivery(conn, organization, row.delivery_id, at, 'claim-error',
          buffer.audit, 'queued');
        continue;
      }
      if (!events.includes(row.event)) {
        failDelivery(conn, organization, row.delivery_id, at, 'unsubscribed',
          buffer.audit, 'queued');
        continue;
      }
      if (row.dest_hash !== destination.hash) {
        failDelivery(conn, organization, row.delivery_id, at, 'destination-changed',
          buffer.audit, 'queued');
        continue;
      }
      const expiresAt = at + CLAIM_LEASE_MS;
      if (!Number.isSafeInteger(expiresAt)) throw new RequestError(503, 'unavailable');
      const result = conn.prepare(`
        UPDATE console_webhook_deliveries
        SET status = 'delivering', claimed_at = ?, claim_expires_at = ?,
            code = NULL, reason = NULL
        WHERE organization_id = ? AND delivery_id = ? AND status = 'queued'
      `).run(at, expiresAt, organization, row.delivery_id);
      if (result.changes !== 1) continue;
      const settledRow = loadDelivery(conn, organization, row.delivery_id);
      if (!settledRow || settledRow.status !== 'delivering' ||
          settledRow.claimed_at !== at ||
          settledRow.claim_expires_at !== expiresAt ||
          settledRow.code !== null || settledRow.reason !== null) {
        throw new RequestError(503, 'unavailable');
      }
      const body = JSON.stringify({
        id: row.delivery_id,
        event: row.event,
        auditId: row.audit_id ?? null,
        at: Number(row.at),
      });
      claimed = { id: row.delivery_id, url: destination.url, body };
      if (destination.secret !== undefined) claimed.secret = destination.secret;
      pruneHistory(conn, organization, at);
      return;
    }
    pruneHistory(conn, organization, at);
  });
  buffer.flush();
  return claimed;
}

function requireSettledRow(db, organization, deliveryId, expectedStatus) {
  const row = loadDelivery(db, organization, deliveryId);
  if (!row || row.status !== expectedStatus) {
    throw new RequestError(503, 'unavailable');
  }
  return row;
}

export function settleWebhook({ db, config, now, audit } = {}, receipt) {
  const organization = organizationFrom(config);
  const at = timestamp(now);
  const conn = database(db);
  ensureSchema(conn);
  const env = loadDestinations();
  if (!hasExactKeys(receipt, ['id', 'code', 'reason']) ||
      typeof receipt.id !== 'string' || receipt.id.length < 1 || receipt.id.length > 128 ||
      !(receipt.code === null || Number.isSafeInteger(receipt.code)) ||
      !(receipt.reason === null || typeof receipt.reason === 'string')) {
    throw invalidPayload();
  }
  synchronizeDestinations(conn, organization, env, at, audit);
  const row = loadDelivery(conn, organization, receipt.id);
  if (!row) throw new RequestError(404, 'not-found');
  if (row.status === 'sent' || row.status === 'failed') {
    pruneHistory(conn, organization, at);
    return deliveryView(row, env);
  }
  if (row.status !== 'delivering') throw new RequestError(409, 'not-claimed');
  if (!Number.isSafeInteger(row.claim_expires_at) || row.claim_expires_at <= at) {
    const expired = conn.prepare(`
      UPDATE console_webhook_deliveries
      SET status = 'failed', code = NULL, reason = 'claim-expired',
          settled_at = ?, claim_expires_at = NULL
      WHERE organization_id = ? AND delivery_id = ? AND status = 'delivering'
    `).run(at, organization, receipt.id);
    if (expired.changes !== 1) throw new RequestError(503, 'unavailable');
    const updated = requireSettledRow(conn, organization, receipt.id, 'failed');
    auditReceipt(audit, updated);
    pruneHistory(conn, organization, at);
    return deliveryView(updated, env);
  }
  const code = receipt.code;
  const validCode = Number.isSafeInteger(code) && code >= 100 && code <= 599;
  const sent = validCode && code >= 200 && code <= 299 && receipt.reason === null;
  const storedCode = validCode ? code : null;
  let reason = null;
  if (!sent) {
    if (code !== null && !validCode) reason = 'invalid-response';
    else if (validCode && code >= 300 && code <= 399) reason = 'redirect';
    else if (validCode && code >= 200 && code <= 299) reason = normalizeReason(receipt.reason);
    else if (validCode) reason = 'http-error';
    else reason = normalizeReason(receipt.reason);
  }
  const status = sent ? 'sent' : 'failed';
  const result = conn.prepare(`
    UPDATE console_webhook_deliveries
    SET status = ?, code = ?, reason = ?, settled_at = ?, claim_expires_at = NULL
    WHERE organization_id = ? AND delivery_id = ? AND status = 'delivering'
  `).run(status, storedCode, sent ? null : reason, at, organization, receipt.id);
  if (result.changes !== 1) throw new RequestError(503, 'unavailable');
  const updated = requireSettledRow(conn, organization, receipt.id, status);
  auditReceipt(audit, updated);
  pruneHistory(conn, organization, at);
  return deliveryView(updated, env);
}
