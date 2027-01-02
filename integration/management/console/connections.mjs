// Console connection handoff domain. Requests only describe a short-lived
// handoff intent; opening returns the configured local controller URL and
// never asserts that a remote session succeeded. All functions are
// synchronous and run inside the caller's transaction.

import { createHash, randomBytes } from 'node:crypto';
import { RequestError } from '../server/http.mjs';
import { telemetry } from './telemetry.mjs';

const TTL_MS = 120_000;
const PENDING_PAGE_LIMIT = 100;
const PENDING_SCAN_LIMIT = 10_000;
const STALE_MS = 5 * 60 * 1000;
const MAX_FUTURE_MS = 5 * 60 * 1000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BINDING_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const FINGERPRINT_PATTERN = /^[0-9a-f]{64}$/;
const SESSION_HASH_PATTERN = /^[0-9a-f]{64}$/;
const ATTEMPT_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const REQUEST_KEYS = Object.freeze(['id', 'generation', 'mode', 'client']);
const REQUEST_ATTEMPT_KEYS = Object.freeze([...REQUEST_KEYS, 'attemptId']);
const SITE_PATTERN = /^[\p{L}\p{M}\p{N} _-]{1,64}$/u;
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const PERMISSION_KEYS = Object.freeze([
  'desktop', 'virtualDisplay', 'window', 'terminal', 'fileTransfer', 'privacy', 'requireOtp',
]);
const MODES = new Set(['desktop', 'terminal']);
const CLIENTS = new Set(['app', 'web']);
const ACTIVE_STATES = new Set(['pending', 'approved']);
const DESTINATIONS = Object.freeze([
  ['app', 'RETE_CONSOLE_APP_URL'],
  ['web', 'RETE_CONSOLE_WEB_URL'],
]);

const SCHEMA = `
CREATE TABLE IF NOT EXISTS console_connection_request (
  organization_id TEXT NOT NULL,
  request_id TEXT NOT NULL,
  device_id TEXT NOT NULL,
  binding TEXT NOT NULL,
  generation INTEGER NOT NULL,
  mode TEXT NOT NULL,
  client TEXT NOT NULL,
  attempt_id TEXT,
  operator_key TEXT NOT NULL,
  session_revision_hash TEXT,
  state TEXT NOT NULL,
  consent_state TEXT NOT NULL,
  approval_state TEXT NOT NULL,
  approver_key TEXT,
  issued_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  consent_at INTEGER,
  consent_sequence INTEGER,
  consent_policy_version INTEGER,
  consent_binding TEXT,
  consent_generation INTEGER,
  approval_at INTEGER,
  opened_at INTEGER,
  opened_by_key TEXT,
  ended_at INTEGER,
  reason TEXT,
  PRIMARY KEY (organization_id, request_id)
);
CREATE INDEX IF NOT EXISTS console_connection_device_idx
  ON console_connection_request (organization_id, device_id, state);
CREATE INDEX IF NOT EXISTS console_connection_pending_idx
  ON console_connection_request
    (organization_id, state, approval_state, issued_at, request_id);
`;

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasExactKeys(value, keys) {
  if (!isPlainObject(value) || Object.keys(value).length !== keys.length) return false;
  return keys.every(key => Object.hasOwn(value, key));
}

function validId(value) {
  return typeof value === 'string' && ID_PATTERN.test(value);
}

function validBinding(value) {
  return typeof value === 'string' && BINDING_PATTERN.test(value);
}

function validAttemptId(value) {
  return typeof value === 'string' && value.length === 36 &&
    ATTEMPT_ID_PATTERN.test(value);
}

function validSite(value) {
  return typeof value === 'string' && SITE_PATTERN.test(value) && value.trim() !== '';
}

function validCounter(value, minimum = 0) {
  return Number.isSafeInteger(value) && value >= minimum && value <= MAX_COUNTER;
}

function validPermissions(value) {
  return hasExactKeys(value, PERMISSION_KEYS) &&
    PERMISSION_KEYS.every(key => typeof value[key] === 'boolean');
}

function parseStoredPermissions(source) {
  let parsed;
  try {
    parsed = JSON.parse(source);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!validPermissions(parsed)) throw new RequestError(503, 'unavailable');
  return parsed;
}

function validConsoleRecord(record, id) {
  return isPlainObject(record) &&
    record.id === id &&
    validSite(record.site) &&
    validCounter(record.generation, 1) &&
    validBinding(record.binding) &&
    validCounter(record.sequence, 0) &&
    typeof record.hasReport === 'boolean' &&
    typeof record.suspended === 'boolean';
}

function organizationId(config) {
  const id = config?.organization?.id;
  if (typeof id !== 'string' || id.length < 1 || id.length > 64) {
    throw new RequestError(400, 'invalid-config');
  }
  return id;
}

export function ensureSchema(db) {
  if (!db || typeof db.exec !== 'function' || typeof db.prepare !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  db.exec(SCHEMA);
  const column = db.prepare(
    "SELECT 1 AS found FROM pragma_table_info('console_connection_request') WHERE name = 'session_revision_hash'",
  ).get();
  if (column === undefined) {
    db.exec('ALTER TABLE console_connection_request ADD COLUMN session_revision_hash TEXT');
  }
  const attemptColumn = db.prepare(
    "SELECT 1 AS found FROM pragma_table_info('console_connection_request') WHERE name = 'attempt_id'",
  ).get();
  if (attemptColumn === undefined) {
    db.exec('ALTER TABLE console_connection_request ADD COLUMN attempt_id TEXT');
  }
  db.exec(`
    CREATE UNIQUE INDEX IF NOT EXISTS console_connection_attempt_idx
      ON console_connection_request
        (organization_id, operator_key, session_revision_hash, attempt_id)
      WHERE attempt_id IS NOT NULL AND session_revision_hash IS NOT NULL
  `);
}

function hasTable(db, name) {
  const row = db.prepare(
    "SELECT 1 AS found FROM sqlite_master WHERE type = 'table' AND name = ?",
  ).get(name);
  return row !== undefined;
}

function normalizeError(error) {
  if (error instanceof RequestError) return error;
  if (typeof error?.status === 'number' && typeof error?.code === 'string' &&
      error.code.length > 0) {
    return new RequestError(error.status, error.code);
  }
  return new RequestError(503, 'unavailable');
}

function markTerminal(error, action) {
  if ((action === 'revoked' || action === 'expired') &&
      error instanceof RequestError && !Object.hasOwn(error, 'terminalAction')) {
    Object.defineProperty(error, 'terminalAction', {
      value: action,
      enumerable: true,
      writable: false,
      configurable: false,
    });
  }
  return error;
}

const RECONCILIATION_PROOF_KEYS = Object.freeze(['requestId', 'state']);

function reconciledTerminalAction(ctx, requestId) {
  const proof = ctx?.reconciliationTerminal;
  if (!hasExactKeys(proof, RECONCILIATION_PROOF_KEYS) ||
      proof.requestId !== requestId) {
    return null;
  }
  return proof.state === 'expired' || proof.state === 'revoked' ? proof.state : null;
}

function sessionRevisionHash(ctx) {
  const revision = ctx?.sessionRevision;
  if (typeof revision !== 'string' || revision.length === 0) {
    throw new RequestError(401, 'unauthenticated');
  }
  return createHash('sha256').update(revision, 'utf8').digest('hex');
}

function mapRegistryError(error) {
  const mapped = normalizeError(error);
  if (mapped.status === 401) return new RequestError(401, 'unauthenticated');
  return mapped;
}

function authorizeDevice(ctx, id) {
  if (!ctx.registry || typeof ctx.registry.consoleDevice !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  let record;
  try {
    record = ctx.registry.consoleDevice(ctx.member, id);
  } catch (error) {
    throw mapRegistryError(error);
  }
  if (!validConsoleRecord(record, id)) throw new RequestError(403, 'forbidden');
  return record;
}

function readScopedTelemetry(ctx, id) {
  try {
    return telemetry(ctx, 'telemetry.read', { id });
  } catch (error) {
    throw normalizeError(error);
  }
}

function requireAdminContext(ctx, { requireActor = false } = {}) {
  if (!ctx || typeof ctx !== 'object' || !ctx.member ||
      typeof ctx.member.id !== 'string' || ctx.member.id.length === 0) {
    throw new RequestError(401, 'unauthenticated');
  }
  if (!Number.isSafeInteger(ctx.now) || ctx.now < 0) {
    throw new RequestError(400, 'invalid-time');
  }
  if (ctx.admin !== true) throw new RequestError(403, 'forbidden');
  if (typeof ctx.requireAdmin === 'function') ctx.requireAdmin();
  const organization = organizationId(ctx.config);
  ensureSchema(ctx.db);
  let actorKey = null;
  if (requireActor) {
    actorKey = ctx.actorKey;
    if (typeof actorKey !== 'string' || actorKey.length === 0 || actorKey.length > 256) {
      throw new RequestError(401, 'unauthenticated');
    }
  }
  return { organization, now: ctx.now, actorKey };
}

function ctxAudit(ctx) {
  return (event, target, summary) => {
    if (typeof ctx?.audit === 'function') ctx.audit(event, target, summary);
  };
}

function auditOf(environment) {
  return (event, target, summary) => {
    if (typeof environment?.audit === 'function') {
      environment.audit(event, target, summary);
    }
  };
}

function safeLabel(value, fallback, maxLength) {
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.length > 0 && trimmed.length <= maxLength &&
        !/[\u0000-\u001f\u007f]/.test(trimmed)) {
      return trimmed;
    }
  }
  return fallback;
}

function safeDestination(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) return null;
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || !url.hostname) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (/^https:\/\/[^/?#]*@/i.test(value)) return null;
  const cut = value.search(/[?#]/);
  const clean = cut === -1 ? value : value.slice(0, cut);
  return clean.length > 0 ? clean : null;
}

function configuredDestinations() {
  const result = {};
  for (const [key, environment] of DESTINATIONS) {
    const value = safeDestination(process.env[environment]);
    if (value !== null) result[key] = value;
  }
  return result;
}

function modeAllowed(permissions, mode) {
  if (!permissions) return false;
  return mode === 'desktop'
    ? permissions.desktop === true
    : permissions.terminal === true;
}

function eligibilityFailure(view, record, mode) {
  if (record.suspended) return 'suspended';
  if (!record.hasReport) return 'no-report';
  if (!view) return 'unavailable';
  if (view.stale) return 'stale-telemetry';
  if (view.generation !== record.generation) return 'scope-changed';
  if (view.pairing !== 'paired') return 'not-paired';
  if (view.auth !== 'verified') return 'auth-required';
  if (view.error !== null) return 'device-unavailable';
  if (view.route !== 'direct' && view.route !== 'relay') return 'device-unavailable';
  if (view.permissions === null || view.permissions === undefined) return 'permission-required';
  if (!Number.isSafeInteger(view.version) || !Number.isSafeInteger(view.appliedVersion) ||
      view.appliedVersion !== view.version) {
    return 'policy-mismatch';
  }
  if (mode !== null && !modeAllowed(view.permissions, mode)) return 'permission-required';
  return null;
}

function eligibilityError(failure) {
  if (failure === 'unavailable') return new RequestError(503, 'unavailable');
  return new RequestError(409, failure);
}

function consentStatus(value) {
  if (value === 'allowed' || value === 'denied' || value === 'revoked') return value;
  return 'pending';
}

function approvalStatus(value) {
  if (value === 'approved' || value === 'rejected') return value;
  return 'pending';
}

function connectionView(row) {
  return {
    requestId: row.request_id,
    id: row.device_id,
    generation: row.generation,
    mode: row.mode,
    client: row.client,
    state: row.state,
    consent: consentStatus(row.consent_state),
    approval: approvalStatus(row.approval_state),
    issuedAt: row.issued_at,
    expiresAt: row.expires_at,
    reason: row.reason ?? null,
  };
}

function consentPolicyMatches(row, view) {
  const freshVersion = Number.isSafeInteger(view?.version) ? view.version : null;
  return freshVersion !== null &&
    Number.isSafeInteger(row.consent_policy_version) &&
    row.consent_policy_version === freshVersion;
}

function devicePolicyMatches(row, policy) {
  return policy !== null && policy !== undefined &&
    Number.isSafeInteger(row.consent_policy_version) &&
    row.consent_policy_version === policy.version;
}

function enforceConsentPolicy(db, row, view, now, audit) {
  if (!ACTIVE_STATES.has(row.state) || row.consent_state !== 'allowed') {
    return { row, changed: false };
  }
  if (consentPolicyMatches(row, view)) return { row, changed: false };
  return revokeRowWithAudit(db, row, 'permissions-changed', now, audit);
}

function loadRequest(db, organization, requestId) {
  return db.prepare(`
    SELECT * FROM console_connection_request
    WHERE organization_id = ? AND request_id = ?
  `).get(organization, requestId);
}

function loadAttemptRequest(db, organization, operatorKey, sessionHash, attemptId) {
  return db.prepare(`
    SELECT * FROM console_connection_request
    WHERE organization_id = ? AND operator_key = ?
      AND session_revision_hash = ? AND attempt_id = ?
  `).get(organization, operatorKey, sessionHash, attemptId);
}

function attemptMatches(row, payload) {
  return row.device_id === payload.id &&
    row.generation === payload.generation &&
    row.mode === payload.mode &&
    row.client === payload.client;
}

function newRequestId(db, organization) {
  for (let attempt = 0; attempt < 5; attempt += 1) {
    const requestId = `conn_${randomBytes(18).toString('base64url')}`;
    if (!loadRequest(db, organization, requestId)) return requestId;
  }
  throw new RequestError(503, 'unavailable');
}

function markRevoked(db, row, reason, now) {
  if (!ACTIVE_STATES.has(row.state)) return { row, changed: false };
  const result = db.prepare(`
    UPDATE console_connection_request
    SET state = 'revoked', reason = ?, ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ? AND state IN ('pending', 'approved')
  `).run(reason, now, now, row.organization_id, row.request_id);
  return {
    row: loadRequest(db, row.organization_id, row.request_id),
    changed: result.changes > 0,
  };
}

function revokeRowWithAudit(db, row, reason, now, audit, onReconciledTerminal = null) {
  const result = markRevoked(db, row, reason, now);
  if (result.changed) {
    audit('connection.revoked', row.device_id,
      `request ${row.request_id} revoked (${reason})`);
    if (typeof onReconciledTerminal === 'function') {
      onReconciledTerminal(row.request_id, 'revoked');
    }
  }
  return result;
}

function expireRow(db, row, now, audit, onReconciledTerminal = null) {
  if (!row || !ACTIVE_STATES.has(row.state) || now < row.expires_at) {
    return { row, changed: false };
  }
  const result = db.prepare(`
    UPDATE console_connection_request
    SET state = 'expired', reason = 'expired', ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state IN ('pending', 'approved')
  `).run(now, now, row.organization_id, row.request_id);
  if (result.changes > 0) {
    audit('connection.expired', row.device_id, `request ${row.request_id} expired`);
    if (typeof onReconciledTerminal === 'function') {
      onReconciledTerminal(row.request_id, 'expired');
    }
    return {
      row: loadRequest(db, row.organization_id, row.request_id),
      changed: true,
    };
  }
  return {
    row: loadRequest(db, row.organization_id, row.request_id),
    changed: false,
  };
}

function expireRows(
  db, organization, now, audit, deviceId = null, onReconciledTerminal = null,
) {
  const rows = deviceId === null
    ? db.prepare(`
        SELECT * FROM console_connection_request
        WHERE organization_id = ? AND state IN ('pending', 'approved')
          AND expires_at <= ?
      `).all(organization, now)
    : db.prepare(`
        SELECT * FROM console_connection_request
        WHERE organization_id = ? AND device_id = ? AND state IN ('pending', 'approved')
          AND expires_at <= ?
      `).all(organization, deviceId, now);
  let changed = 0;
  for (const row of rows) {
    if (expireRow(db, row, now, audit, onReconciledTerminal).changed) changed += 1;
  }
  return changed;
}

function revokeStaleForDevice(db, organization, deviceId, record, now, audit) {
  const changedIds = new Set();
  const rows = db.prepare(`
    SELECT * FROM console_connection_request
    WHERE organization_id = ? AND device_id = ? AND state IN ('pending', 'approved')
  `).all(organization, deviceId);
  for (const row of rows) {
    let outcome;
    if (record.suspended) {
      outcome = revokeRowWithAudit(db, row, 'suspended', now, audit);
    } else if (row.binding !== record.binding || row.generation !== record.generation) {
      outcome = revokeRowWithAudit(db, row, 'identity-changed', now, audit);
    }
    if (outcome?.changed) changedIds.add(row.request_id);
  }
  return changedIds;
}

function releaseRow(db, row, reason, now, audit) {
  const result = db.prepare(`
    UPDATE console_connection_request
    SET state = 'released', reason = ?, ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state = 'approved' AND opened_at IS NOT NULL
  `).run(reason, now, now, row.organization_id, row.request_id);
  if (result.changes > 0) {
    audit('connection.released', row.device_id,
      `request ${row.request_id} released (${reason})`);
  }
  return loadRequest(db, row.organization_id, row.request_id);
}

function cancelRow(db, row, now, audit) {
  const result = db.prepare(`
    UPDATE console_connection_request
    SET state = 'cancelled', reason = 'operator-cancelled', ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state IN ('pending', 'approved') AND opened_at IS NULL
  `).run(now, now, row.organization_id, row.request_id);
  if (result.changes > 0) {
    audit('connection.cancelled', row.device_id, `request ${row.request_id} cancelled`);
  }
  return loadRequest(db, row.organization_id, row.request_id);
}

function reconcileOwnedRequest(ctx, auth, requestId) {
  const { organization, now, actorKey } = auth;
  const audit = ctxAudit(ctx);
  const currentSessionHash = sessionRevisionHash(ctx);
  let row = loadRequest(ctx.db, organization, requestId);
  if (!row) throw new RequestError(404, 'not-found');
  if (row.operator_key !== actorKey) throw new RequestError(403, 'forbidden');
  if (typeof row.session_revision_hash !== 'string' ||
      row.session_revision_hash.length === 0 ||
      row.session_revision_hash !== currentSessionHash) {
    throw new RequestError(403, 'forbidden');
  }
  let record;
  try {
    record = authorizeDevice(ctx, row.device_id);
  } catch (error) {
    const mapped = mapRegistryError(error);
    if ([401, 403, 404].includes(mapped.status)) {
      const outcome = revokeRowWithAudit(ctx.db, row, 'scope-changed', now, audit);
      if (outcome.changed) markTerminal(mapped, 'revoked');
    }
    throw mapped;
  }
  let view;
  try {
    view = readScopedTelemetry(ctx, row.device_id);
  } catch (error) {
    const mapped = normalizeError(error);
    if ([401, 403, 404].includes(mapped.status)) {
      const outcome = revokeRowWithAudit(ctx.db, row, 'scope-changed', now, audit);
      if (outcome.changed) markTerminal(mapped, 'revoked');
    }
    throw mapped;
  }
  let terminalAction = null;
  if (record.suspended) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'suspended', now, audit);
    row = outcome.row;
    if (outcome.changed) terminalAction = 'revoked';
  } else if (row.generation !== record.generation || row.binding !== record.binding) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'identity-changed', now, audit);
    row = outcome.row;
    if (outcome.changed) terminalAction = 'revoked';
  }
  const expired = expireRow(ctx.db, row, now, audit);
  row = expired.row;
  if (expired.changed) terminalAction = 'expired';
  const enforced = enforceConsentPolicy(ctx.db, row, view, now, audit);
  row = enforced.row;
  if (enforced.changed) terminalAction = 'revoked';
  return { row, record, view, terminalAction };
}

function deviceLabels(ctx, record) {
  let name = safeLabel(record.name, record.id, 128);
  let group = safeLabel(record.group, null, 64);
  const registry = ctx?.registry;
  if (registry && typeof registry.detail === 'function') {
    let device = null;
    try {
      const detail = registry.detail(ctx.member, record.id);
      if (detail && typeof detail === 'object' &&
          detail.device && typeof detail.device === 'object') {
        device = detail.device;
      }
    } catch {
      device = null;
    }
    if (device !== null) {
      name = safeLabel(device.name, safeLabel(record.name, record.id, 128), 128);
      let rawGroup = record.group;
      if (Object.hasOwn(device, 'group')) {
        rawGroup = device.group && typeof device.group === 'object'
          ? device.group.label
          : device.group;
      }
      group = safeLabel(rawGroup, group, 64);
    }
  }
  return { name, group };
}

function listConnections(ctx, payload) {
  const { organization } = requireAdminContext(ctx);
  if (!hasExactKeys(payload, [])) throw new RequestError(400, 'invalid-payload');
  const ids = [];
  if (hasTable(ctx.db, 'console_telemetry_state')) {
    const rows = ctx.db.prepare(`
      SELECT DISTINCT device_id FROM console_telemetry_state
      WHERE organization_id = ? ORDER BY device_id
    `).all(organization);
    for (const row of rows) {
      if (validId(row.device_id)) ids.push(row.device_id);
    }
  }
  const items = [];
  for (const id of ids) {
    let record;
    try {
      record = authorizeDevice(ctx, id);
    } catch (error) {
      const mapped = mapRegistryError(error);
      if ([401, 403, 404].includes(mapped.status)) continue;
      throw mapped;
    }
    if (record.suspended || !record.hasReport) continue;
    let view;
    try {
      view = readScopedTelemetry(ctx, id);
    } catch (error) {
      const mapped = normalizeError(error);
      if ([401, 403, 404].includes(mapped.status)) continue;
      throw mapped;
    }
    if (eligibilityFailure(view, record, null) !== null) continue;
    const permissions = view.permissions;
    const labels = deviceLabels(ctx, record);
    items.push({
      id: record.id,
      name: labels.name,
      site: record.site,
      group: labels.group,
      generation: record.generation,
      desktop: permissions.desktop === true,
      terminal: permissions.terminal === true,
      requireOtp: permissions.requireOtp === true,
      auth: 'verified',
      route: view.route,
    });
  }
  return { items, destinations: configuredDestinations() };
}

function requestConnection(ctx, payload) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  const hasAttemptId = isPlainObject(payload) && Object.hasOwn(payload, 'attemptId');
  if (!hasExactKeys(payload, hasAttemptId ? REQUEST_ATTEMPT_KEYS : REQUEST_KEYS) ||
      !validId(payload.id) || !validCounter(payload.generation, 1) ||
      !MODES.has(payload.mode) || !CLIENTS.has(payload.client) ||
      (hasAttemptId && !validAttemptId(payload.attemptId))) {
    throw new RequestError(400, 'invalid-payload');
  }
  const attemptId = hasAttemptId ? payload.attemptId : null;
  const { organization, now, actorKey } = auth;
  const sessionHash = sessionRevisionHash(ctx);
  const audit = ctxAudit(ctx);
  const id = payload.id;
  if (attemptId !== null) {
    const existing = loadAttemptRequest(
      ctx.db, organization, actorKey, sessionHash, attemptId);
    if (existing) {
      if (!attemptMatches(existing, payload)) {
        throw new RequestError(409, 'conflict');
      }
      const reconciled = reconcileOwnedRequest(ctx, auth, existing.request_id);
      return connectionView(reconciled.row);
    }
  }
  const record = authorizeDevice(ctx, id);
  if (record.generation !== payload.generation) {
    throw new RequestError(409, 'stale-generation');
  }
  const view = readScopedTelemetry(ctx, id);
  if (view.generation !== record.generation) {
    throw new RequestError(409, 'scope-changed');
  }
  revokeStaleForDevice(ctx.db, organization, id, record, now, audit);
  const failure = eligibilityFailure(view, record, payload.mode);
  if (failure !== null) throw eligibilityError(failure);
  const requestId = newRequestId(ctx.db, organization);
  const expiresAt = now + TTL_MS;
  if (!Number.isSafeInteger(expiresAt)) throw new RequestError(400, 'invalid-time');
  ctx.db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       attempt_id, operator_key, session_revision_hash, state, consent_state,
       approval_state, approver_key, issued_at, expires_at, updated_at, consent_at,
       consent_sequence, consent_policy_version, consent_binding, consent_generation,
       approval_at, opened_at, opened_by_key, ended_at, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'pending', 'none', 'pending', NULL,
      ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
  `).run(organization, requestId, id, record.binding, record.generation,
    payload.mode, payload.client, attemptId, actorKey, sessionHash, now, expiresAt, now);
  const row = loadRequest(ctx.db, organization, requestId);
  audit('connection.requested', id,
    `request ${requestId} requested for ${payload.mode} via ${payload.client}`);
  return connectionView(row);
}

function statusConnection(ctx, payload) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  if (!hasExactKeys(payload, ['requestId']) || !validId(payload.requestId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const { row } = reconcileOwnedRequest(ctx, auth, payload.requestId);
  return { ...connectionView(row), opened: validCounter(row.opened_at, 0) };
}

function cancelConnection(ctx, payload) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  if (!hasExactKeys(payload, ['requestId']) || !validId(payload.requestId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const audit = ctxAudit(ctx);
  let { row } = reconcileOwnedRequest(ctx, auth, payload.requestId);
  if (row.state === 'approved' && row.opened_at !== null) {
    row = releaseRow(ctx.db, row, 'operator-released', auth.now, audit);
  } else if (row.state === 'pending' || row.state === 'approved') {
    row = cancelRow(ctx.db, row, auth.now, audit);
  }
  return connectionView(row);
}

function releaseConnection(ctx, payload) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  if (!hasExactKeys(payload, ['requestId']) || !validId(payload.requestId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const audit = ctxAudit(ctx);
  const reconciled = reconcileOwnedRequest(ctx, auth, payload.requestId);
  let { row } = reconciled;
  if (row.state === 'released') return connectionView(row);
  if (row.state !== 'approved' || row.opened_at === null) {
    const error = new RequestError(409, 'not-opened');
    if (reconciled.terminalAction !== null) markTerminal(error, reconciled.terminalAction);
    throw error;
  }
  row = releaseRow(ctx.db, row, 'operator-released', auth.now, audit);
  return connectionView(row);
}

function openConnection(ctx, payload) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  if (!hasExactKeys(payload, ['requestId']) || !validId(payload.requestId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const audit = ctxAudit(ctx);
  const { organization, now, actorKey } = auth;
  const reconciled = reconcileOwnedRequest(ctx, auth, payload.requestId);
  const { record, view, terminalAction } = reconciled;
  let { row } = reconciled;
  if (row.state === 'expired') {
    const error = new RequestError(409, 'expired');
    if (terminalAction === 'expired') markTerminal(error, 'expired');
    throw error;
  }
  if (row.state === 'revoked') {
    const error = new RequestError(409, 'revoked');
    if (terminalAction === 'revoked') markTerminal(error, 'revoked');
    throw error;
  }
  if (row.opened_at !== null) throw new RequestError(409, 'already-opened');
  if (row.state !== 'approved' || row.consent_state !== 'allowed' ||
      row.approval_state !== 'approved' || typeof row.approver_key !== 'string' ||
      row.approver_key.length === 0 || row.approver_key === row.operator_key) {
    throw new RequestError(409, 'not-approved');
  }
  if (!Number.isSafeInteger(row.consent_at) || row.consent_at > now ||
      now - row.consent_at > TTL_MS || row.consent_binding !== record.binding ||
      row.consent_generation !== record.generation ||
      !consentPolicyMatches(row, view)) {
    throw new RequestError(409, 'consent-stale');
  }
  const failure = eligibilityFailure(view, record, row.mode);
  if (failure !== null) throw eligibilityError(failure);
  const origin = safeDestination(process.env[row.client === 'app'
    ? 'RETE_CONSOLE_APP_URL'
    : 'RETE_CONSOLE_WEB_URL']);
  if (origin === null) throw new RequestError(503, 'destination-unavailable');
  const result = ctx.db.prepare(`
    UPDATE console_connection_request
    SET opened_at = ?, opened_by_key = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state = 'approved' AND opened_at IS NULL
  `).run(now, actorKey, now, organization, payload.requestId);
  if (result.changes !== 1) throw new RequestError(409, 'already-opened');
  row = loadRequest(ctx.db, organization, payload.requestId);
  audit('connection.opened', row.device_id,
    `request ${row.request_id} opened for ${row.client}`);
  return { request: connectionView(row), origin };
}

function readConsoleBinding(registry, id, generation, fingerprint) {
  if (!registry || typeof registry.consoleBinding !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  let binding;
  try {
    binding = registry.consoleBinding(id, generation, fingerprint);
  } catch (error) {
    const mapped = normalizeError(error);
    if ([401, 403, 404].includes(mapped.status)) {
      throw new RequestError(403, 'forbidden');
    }
    throw mapped;
  }
  if (!validConsoleRecord(binding, id) || binding.generation !== generation) {
    throw new RequestError(403, 'forbidden');
  }
  return binding;
}

function loadDeviceState(db, organization, id, binding) {
  if (!hasTable(db, 'console_telemetry_state')) return null;
  return db.prepare(`
    SELECT observed_at, route, pairing, auth, error, applied_version,
      last_sequence, generation
    FROM console_telemetry_state
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, id, binding) ?? null;
}

function loadDevicePolicy(db, organization, id, binding) {
  if (!hasTable(db, 'console_telemetry_policy')) return null;
  const row = db.prepare(`
    SELECT version, permissions, generation FROM console_telemetry_policy
    WHERE organization_id = ? AND device_id = ? AND binding = ?
  `).get(organization, id, binding);
  if (!row) return null;
  if (!validCounter(row.version, 0)) throw new RequestError(503, 'unavailable');
  return {
    version: row.version,
    generation: row.generation,
    permissions: parseStoredPermissions(row.permissions),
  };
}

function devicePaired(state, record) {
  return Boolean(record.hasReport) && state !== null &&
    state.generation === record.generation &&
    state.last_sequence === record.sequence &&
    state.pairing === 'paired';
}

function consentEligibility(state, policy, record, mode, now) {
  if (record.suspended) return 'suspended';
  if (!record.hasReport) return 'no-report';
  if (!state || state.generation !== record.generation) return 'not-paired';
  if (state.last_sequence !== record.sequence) return 'stale-telemetry';
  const observedAt = Number.isSafeInteger(state.observed_at) ? state.observed_at : null;
  if (observedAt === null || observedAt > now + MAX_FUTURE_MS ||
      now - observedAt > STALE_MS) {
    return 'stale-telemetry';
  }
  if (state.pairing !== 'paired') return 'not-paired';
  if (state.auth !== 'verified') return 'auth-required';
  if (state.error !== null) return 'device-unavailable';
  if (state.route !== 'direct' && state.route !== 'relay') return 'device-unavailable';
  if (!policy || policy.generation !== record.generation) return 'permission-required';
  if (!Number.isSafeInteger(state.applied_version) ||
      state.applied_version !== policy.version) {
    return 'policy-mismatch';
  }
  if (!modeAllowed(policy.permissions, mode)) return 'permission-required';
  return null;
}

function consentOutcome(row, outcome) {
  return { requestId: row.request_id, state: row.state, outcome };
}

function pollDevice(db, organization, record, now, audit) {
  revokeStaleForDevice(db, organization, record.id, record, now, audit);
  expireRows(db, organization, now, audit, record.id);
  if (record.suspended) return { items: [] };
  const state = loadDeviceState(db, organization, record.id, record.binding);
  if (!devicePaired(state, record)) return { items: [] };
  const policy = loadDevicePolicy(db, organization, record.id, record.binding);
  if (!policy || policy.generation !== record.generation) return { items: [] };
  const rows = db.prepare(`
    SELECT request_id, mode, client, issued_at, expires_at
    FROM console_connection_request
    WHERE organization_id = ? AND device_id = ? AND binding = ? AND generation = ?
      AND state = 'pending' AND consent_state = 'none' AND expires_at > ?
    ORDER BY issued_at ASC, request_id ASC LIMIT 100
  `).all(organization, record.id, record.binding, record.generation, now);
  const items = [];
  for (const row of rows) {
    if (consentEligibility(state, policy, record, row.mode, now) !== null) continue;
    items.push({
      requestId: row.request_id,
      mode: row.mode,
      client: row.client,
      issuedAt: row.issued_at,
      expiresAt: row.expires_at,
    });
  }
  return { items };
}

function recheckAllowedConsent(db, organization, row, record, now, audit) {
  const refuse = (reason, error) => {
    const outcome = revokeRowWithAudit(db, row, reason, now, audit);
    if (outcome.changed) markTerminal(error, 'revoked');
    throw error;
  };
  if (row.binding !== record.binding || row.generation !== record.generation ||
      row.consent_binding !== record.binding ||
      row.consent_generation !== record.generation) {
    refuse('identity-changed', new RequestError(403, 'forbidden'));
  }
  if (record.suspended) refuse('suspended', new RequestError(409, 'suspended'));
  const state = loadDeviceState(db, organization, record.id, record.binding);
  const policy = loadDevicePolicy(db, organization, record.id, record.binding);
  const failure = consentEligibility(state, policy, record, row.mode, now);
  if (failure !== null) {
    const reason = failure === 'policy-mismatch' || failure === 'permission-required'
      ? 'permissions-changed'
      : failure;
    refuse(reason, eligibilityError(failure));
  }
  if (!devicePolicyMatches(row, policy)) {
    refuse('permissions-changed', new RequestError(409, 'revoked'));
  }
  return consentOutcome(row, 'allowed');
}

function allowDevice(db, organization, row, record, body, now, audit) {
  const expired = expireRow(db, row, now, audit);
  row = expired.row;
  if (row.state === 'expired') {
    const error = new RequestError(409, 'expired');
    if (expired.changed) markTerminal(error, 'expired');
    throw error;
  }
  if (row.consent_state === 'allowed' && ACTIVE_STATES.has(row.state)) {
    return recheckAllowedConsent(db, organization, row, record, now, audit);
  }
  if (row.state !== 'pending' || row.consent_state !== 'none') {
    throw new RequestError(409, 'invalid-state');
  }
  const state = loadDeviceState(db, organization, record.id, record.binding);
  const policy = loadDevicePolicy(db, organization, record.id, record.binding);
  const failure = consentEligibility(state, policy, record, row.mode, now);
  if (failure !== null) throw eligibilityError(failure);
  if (policy.permissions.requireOtp === true) {
    if (row.approval_state !== 'approved' || typeof row.approver_key !== 'string' ||
        row.approver_key.length === 0 || row.approver_key === row.operator_key) {
      throw new RequestError(409, 'approval-required');
    }
  }
  const nextState = row.approval_state === 'approved' ? 'approved' : 'pending';
  const result = db.prepare(`
    UPDATE console_connection_request
    SET consent_state = 'allowed', consent_at = ?, consent_sequence = ?,
      consent_policy_version = ?, consent_binding = ?, consent_generation = ?,
      state = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state = 'pending' AND consent_state = 'none'
  `).run(now, body.sequence, policy.version, record.binding, record.generation,
    nextState, now, organization, row.request_id);
  if (result.changes !== 1) {
    const current = loadRequest(db, organization, row.request_id);
    if (current && current.consent_state === 'allowed' &&
        ACTIVE_STATES.has(current.state)) {
      return recheckAllowedConsent(db, organization, current, record, now, audit);
    }
    throw new RequestError(409, 'conflict');
  }
  row = loadRequest(db, organization, row.request_id);
  audit('connection.consent.allowed', record.id,
    `request ${row.request_id} allowed for ${row.mode} via ${row.client}`);
  return consentOutcome(row, 'allowed');
}

function denyDevice(db, organization, row, record, body, now, audit) {
  const expired = expireRow(db, row, now, audit);
  row = expired.row;
  if (row.state === 'expired') {
    const error = new RequestError(409, 'expired');
    if (expired.changed) markTerminal(error, 'expired');
    throw error;
  }
  if (row.state === 'rejected' && row.consent_state === 'denied') {
    return consentOutcome(row, 'denied');
  }
  if (!ACTIVE_STATES.has(row.state) || row.opened_at !== null) {
    throw new RequestError(409, 'invalid-state');
  }
  const result = db.prepare(`
    UPDATE console_connection_request
    SET consent_state = 'denied', consent_at = ?, consent_sequence = ?,
      consent_binding = ?, consent_generation = ?, state = 'rejected',
      reason = 'host-denied', ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state IN ('pending', 'approved') AND opened_at IS NULL
  `).run(now, body.sequence, record.binding, record.generation, now, now,
    organization, row.request_id);
  if (result.changes !== 1) {
    const current = loadRequest(db, organization, row.request_id);
    if (current && current.state === 'rejected' && current.consent_state === 'denied') {
      return consentOutcome(current, 'denied');
    }
    throw new RequestError(409, 'conflict');
  }
  row = loadRequest(db, organization, row.request_id);
  audit('connection.consent.denied', record.id, `request ${row.request_id} denied`);
  return consentOutcome(row, 'denied');
}

function revokeDevice(db, organization, row, record, body, now, audit) {
  const expired = expireRow(db, row, now, audit);
  row = expired.row;
  if (row.state === 'expired') {
    const error = new RequestError(409, 'expired');
    if (expired.changed) markTerminal(error, 'expired');
    throw error;
  }
  if (!ACTIVE_STATES.has(row.state)) {
    const outcome = row.state === 'revoked' ? 'revoked' : row.state;
    return consentOutcome(row, outcome);
  }
  const result = db.prepare(`
    UPDATE console_connection_request
    SET consent_state = 'revoked', consent_at = ?, consent_sequence = ?,
      consent_binding = ?, consent_generation = ?, state = 'revoked',
      reason = 'host-revoked', ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state IN ('pending', 'approved')
  `).run(now, body.sequence, record.binding, record.generation, now, now,
    organization, row.request_id);
  if (result.changes !== 1) {
    const current = loadRequest(db, organization, row.request_id);
    const outcome = current.state === 'revoked' ? 'revoked' : current.state;
    return consentOutcome(current, outcome);
  }
  row = loadRequest(db, organization, row.request_id);
  audit('connection.consent.revoked', record.id, `request ${row.request_id} revoked`);
  return consentOutcome(row, 'revoked');
}

export function reconcileConnectionSessions(environment) {
  const { db, config, now, audit, isActive } = environment ?? {};
  const strict = environment?.strictSessionLiveness === true;
  const onReconciledTerminal = typeof environment?.onReconciledTerminal === 'function'
    ? environment.onReconciledTerminal
    : null;
  const organization = organizationId(config);
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RequestError(400, 'invalid-time');
  }
  const counts = { expired: 0, revoked: 0 };
  if (!db || typeof db.prepare !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  if (!hasTable(db, 'console_connection_request')) return counts;
  if (typeof isActive !== 'function') {
    throw new RequestError(400, 'invalid-config');
  }
  const auditFn = typeof audit === 'function' ? audit : () => {};
  counts.expired = expireRows(
    db, organization, now, auditFn, null, onReconciledTerminal);
  const rows = db.prepare(`
    SELECT * FROM console_connection_request
    WHERE organization_id = ? AND state IN ('pending', 'approved')
  `).all(organization);
  for (const row of rows) {
    const hash = row.session_revision_hash;
    let active = false;
    if (typeof hash === 'string' && SESSION_HASH_PATTERN.test(hash)) {
      if (strict) {
        let result;
        try {
          result = isActive(hash);
        } catch {
          throw new RequestError(503, 'unavailable');
        }
        if (typeof result !== 'boolean') {
          throw new RequestError(503, 'unavailable');
        }
        active = result;
      } else {
        try {
          active = isActive(hash) === true;
        } catch {
          active = false;
        }
      }
    }
    if (active) continue;
    const outcome = revokeRowWithAudit(
      db, row, 'session-invalid', now, auditFn, onReconciledTerminal);
    if (outcome.changed) counts.revoked += 1;
  }
  return counts;
}

export function deviceConsent(environment, body, fingerprint) {
  const { db, registry, config, now } = environment ?? {};
  const organization = organizationId(config);
  if (!Number.isSafeInteger(now) || now < 0) throw new RequestError(400, 'invalid-time');
  if (!isPlainObject(body) || typeof body.action !== 'string') {
    throw new RequestError(400, 'invalid-payload');
  }
  let requestId = null;
  if (body.action === 'poll') {
    if (!hasExactKeys(body, ['action', 'id', 'generation', 'sequence'])) {
      throw new RequestError(400, 'invalid-payload');
    }
  } else if (['allow', 'deny', 'revoke'].includes(body.action)) {
    if (!hasExactKeys(body, ['action', 'id', 'generation', 'sequence', 'requestId'])) {
      throw new RequestError(400, 'invalid-payload');
    }
    requestId = body.requestId;
  } else {
    throw new RequestError(400, 'invalid-payload');
  }
  if (!validId(body.id) || !validCounter(body.generation, 1) ||
      !validCounter(body.sequence, 0) ||
      (requestId !== null && !validId(requestId))) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (typeof fingerprint !== 'string' || !FINGERPRINT_PATTERN.test(fingerprint)) {
    throw new RequestError(403, 'forbidden');
  }
  const record = readConsoleBinding(registry, body.id, body.generation, fingerprint);
  if (body.sequence !== record.sequence) {
    throw new RequestError(409,
      body.sequence < record.sequence ? 'stale-sequence' : 'sequence-mismatch');
  }
  ensureSchema(db);
  const audit = auditOf(environment);
  if (body.action === 'poll') {
    return pollDevice(db, organization, record, now, audit);
  }
  const staleChanged = revokeStaleForDevice(db, organization, record.id, record, now, audit);
  let row = loadRequest(db, organization, requestId);
  if (!row) throw new RequestError(404, 'not-found');
  if (row.device_id !== record.id) throw new RequestError(403, 'forbidden');
  if (row.binding !== record.binding || row.generation !== record.generation) {
    const outcome = revokeRowWithAudit(db, row, 'identity-changed', now, audit);
    const error = new RequestError(403, 'forbidden');
    if (outcome.changed || staleChanged.has(row.request_id)) {
      markTerminal(error, 'revoked');
    }
    throw error;
  }
  if (record.suspended && body.action !== 'revoke') {
    const error = new RequestError(409, 'suspended');
    if (staleChanged.has(row.request_id)) markTerminal(error, 'revoked');
    throw error;
  }
  try {
    if (body.action === 'allow') {
      return allowDevice(db, organization, row, record, body, now, audit);
    }
    if (body.action === 'deny') {
      return denyDevice(db, organization, row, record, body, now, audit);
    }
    return revokeDevice(db, organization, row, record, body, now, audit);
  } catch (error) {
    if (staleChanged.has(row.request_id) && error instanceof RequestError &&
        !Object.hasOwn(error, 'terminalAction')) {
      markTerminal(error, 'revoked');
    }
    throw error;
  }
}

export function decideConnection(ctx, decision) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  if (!hasExactKeys(decision, ['requestId', 'allow']) ||
      !validId(decision.requestId) || typeof decision.allow !== 'boolean') {
    throw new RequestError(400, 'invalid-payload');
  }
  const { organization, now, actorKey } = auth;
  const audit = ctxAudit(ctx);
  let row = loadRequest(ctx.db, organization, decision.requestId);
  if (!row) throw new RequestError(404, 'not-found');
  if (row.state === 'pending' && row.approval_state === 'pending') {
    if (!sessionActiveForRow(ctx, row)) {
      const outcome = revokeRowWithAudit(ctx.db, row, 'session-invalid', now, audit);
      const error = new RequestError(409, 'revoked');
      if (outcome.changed) markTerminal(error, 'revoked');
      throw error;
    }
  }
  let record;
  try {
    record = authorizeDevice(ctx, row.device_id);
  } catch (error) {
    throw mapRegistryError(error);
  }
  if (record.suspended) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'suspended', now, audit);
    const error = new RequestError(409, 'suspended');
    if (outcome.changed) markTerminal(error, 'revoked');
    throw error;
  }
  if (row.binding !== record.binding || row.generation !== record.generation) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'identity-changed', now, audit);
    const error = new RequestError(409, 'identity-changed');
    if (outcome.changed) markTerminal(error, 'revoked');
    throw error;
  }
  const expired = expireRow(ctx.db, row, now, audit);
  row = expired.row;
  if (row.state !== 'pending' || row.approval_state !== 'pending') {
    if (row.state === 'expired') {
      const error = new RequestError(409, 'expired');
      if (expired.changed ||
          reconciledTerminalAction(ctx, row.request_id) === 'expired') {
        markTerminal(error, 'expired');
      }
      throw error;
    }
    if (row.state === 'revoked') {
      const error = new RequestError(409, 'revoked');
      if (reconciledTerminalAction(ctx, row.request_id) === 'revoked') {
        markTerminal(error, 'revoked');
      }
      throw error;
    }
    throw new RequestError(409, 'not-pending');
  }
  if (row.operator_key === actorKey) {
    throw new RequestError(403, 'forbidden');
  }
  if (row.consent_state === 'allowed') {
    let view;
    try {
      view = readScopedTelemetry(ctx, row.device_id);
    } catch (error) {
      const mapped = normalizeError(error);
      if ([401, 403, 404].includes(mapped.status)) {
        const outcome = revokeRowWithAudit(ctx.db, row, 'scope-changed', now, audit);
        if (outcome.changed) markTerminal(mapped, 'revoked');
      }
      throw mapped;
    }
    const enforced = enforceConsentPolicy(ctx.db, row, view, now, audit);
    row = enforced.row;
    if (enforced.changed) {
      const error = new RequestError(409, 'revoked');
      markTerminal(error, 'revoked');
      throw error;
    }
  }
  if (decision.allow) {
    const nextState = row.consent_state === 'allowed' ? 'approved' : 'pending';
    const result = ctx.db.prepare(`
      UPDATE console_connection_request
      SET approval_state = 'approved', approver_key = ?, approval_at = ?,
        state = ?, updated_at = ?
      WHERE organization_id = ? AND request_id = ?
        AND state = 'pending' AND approval_state = 'pending'
    `).run(actorKey, now, nextState, now, organization, row.request_id);
    if (result.changes !== 1) throw new RequestError(409, 'conflict');
    row = loadRequest(ctx.db, organization, row.request_id);
    audit('connection.approved', row.device_id, `request ${row.request_id} approved`);
    return connectionView(row);
  }
  const result = ctx.db.prepare(`
    UPDATE console_connection_request
    SET approval_state = 'rejected', approver_key = ?, approval_at = ?,
      state = 'rejected', reason = 'operator-rejected', ended_at = ?, updated_at = ?
    WHERE organization_id = ? AND request_id = ?
      AND state = 'pending' AND approval_state = 'pending'
  `).run(actorKey, now, now, now, organization, row.request_id);
  if (result.changes !== 1) throw new RequestError(409, 'conflict');
  row = loadRequest(ctx.db, organization, row.request_id);
  audit('connection.rejected', row.device_id, `request ${row.request_id} rejected`);
  return connectionView(row);
}

export function revokeApproval(ctx, payload) {
  const auth = requireAdminContext(ctx, { requireActor: true });
  if (!hasExactKeys(payload, ['requestId']) || !validId(payload.requestId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const { organization, now, actorKey } = auth;
  const audit = ctxAudit(ctx);
  let row = loadRequest(ctx.db, organization, payload.requestId);
  if (!row) throw new RequestError(404, 'not-found');
  if (row.operator_key === actorKey) throw new RequestError(403, 'forbidden');
  if (typeof row.approver_key !== 'string' || row.approver_key.length === 0 ||
      row.approver_key !== actorKey) {
    throw new RequestError(403, 'forbidden');
  }
  let record;
  try {
    record = authorizeDevice(ctx, row.device_id);
  } catch (error) {
    throw mapRegistryError(error);
  }
  row = loadRequest(ctx.db, organization, payload.requestId);
  if (!row) throw new RequestError(404, 'not-found');
  if (row.approval_state === 'approved' && ACTIVE_STATES.has(row.state)) {
    if (!sessionActiveForRow(ctx, row)) {
      const outcome = revokeRowWithAudit(ctx.db, row, 'session-invalid', now, audit);
      const error = new RequestError(409, 'revoked');
      if (outcome.changed) markTerminal(error, 'revoked');
      throw error;
    }
  }
  if (record.suspended) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'suspended', now, audit);
    const error = new RequestError(409, 'suspended');
    if (outcome.changed) markTerminal(error, 'revoked');
    throw error;
  }
  if (row.binding !== record.binding || row.generation !== record.generation) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'identity-changed', now, audit);
    const error = new RequestError(409, 'identity-changed');
    if (outcome.changed) markTerminal(error, 'revoked');
    throw error;
  }
  const expired = expireRow(ctx.db, row, now, audit);
  row = expired.row;
  if (row.state === 'expired') {
    const error = new RequestError(409, 'expired');
    if (expired.changed ||
        reconciledTerminalAction(ctx, row.request_id) === 'expired') {
      markTerminal(error, 'expired');
    }
    throw error;
  }
  if (!ACTIVE_STATES.has(row.state) || row.approval_state !== 'approved' ||
      typeof row.approver_key !== 'string' || row.approver_key.length === 0) {
    const error = new RequestError(409, 'not-approved');
    if (row.state === 'revoked' &&
        reconciledTerminalAction(ctx, row.request_id) === 'revoked') {
      markTerminal(error, 'revoked');
    }
    throw error;
  }
  const outcome = revokeRowWithAudit(ctx.db, row, 'approval-revoked', now, audit);
  if (!outcome.changed) {
    if (outcome.row && outcome.row.state === 'revoked' &&
        outcome.row.reason === 'approval-revoked') {
      return connectionView(outcome.row);
    }
    throw new RequestError(409, 'conflict');
  }
  return connectionView(outcome.row);
}

export function sessionActiveForRow(ctx, row) {
  if (typeof ctx?.isConsoleSessionActive !== 'function') return true;
  const hash = row?.session_revision_hash;
  if (typeof hash !== 'string' || !SESSION_HASH_PATTERN.test(hash)) return false;
  let active;
  try {
    active = ctx.isConsoleSessionActive(hash);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (typeof active !== 'boolean') throw new RequestError(503, 'unavailable');
  return active;
}

function pendingRowEligibility(ctx, organization, row, now, audit) {
  if (!sessionActiveForRow(ctx, row)) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'session-invalid', now, audit);
    return { eligible: false, changed: outcome.changed };
  }
  let record;
  try {
    record = authorizeDevice(ctx, row.device_id);
  } catch (error) {
    const mapped = mapRegistryError(error);
    if ([401, 403, 404].includes(mapped.status)) {
      const outcome = revokeRowWithAudit(ctx.db, row, 'scope-changed', now, audit);
      return { eligible: false, changed: outcome.changed };
    }
    throw mapped;
  }
  if (record.suspended) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'suspended', now, audit);
    return { eligible: false, changed: outcome.changed };
  }
  if (row.binding !== record.binding || row.generation !== record.generation) {
    const outcome = revokeRowWithAudit(ctx.db, row, 'identity-changed', now, audit);
    return { eligible: false, changed: outcome.changed };
  }
  if (row.consent_state === 'allowed') {
    if (row.consent_binding !== record.binding ||
        row.consent_generation !== record.generation) {
      const outcome = revokeRowWithAudit(ctx.db, row, 'identity-changed', now, audit);
      return { eligible: false, changed: outcome.changed };
    }
    const state = loadDeviceState(ctx.db, organization, record.id, record.binding);
    const policy = loadDevicePolicy(ctx.db, organization, record.id, record.binding);
    const failure = consentEligibility(state, policy, record, row.mode, now);
    let reason = null;
    if (failure !== null) {
      reason = failure === 'policy-mismatch' || failure === 'permission-required'
        ? 'permissions-changed'
        : failure;
    } else if (!devicePolicyMatches(row, policy)) {
      reason = 'permissions-changed';
    }
    if (reason !== null) {
      const outcome = revokeRowWithAudit(ctx.db, row, reason, now, audit);
      return { eligible: false, changed: outcome.changed };
    }
  }
  return { eligible: true, changed: false };
}

function pendingRowEligible(ctx, organization, row, now, audit) {
  return pendingRowEligibility(ctx, organization, row, now, audit).eligible;
}

function staleApprovalCursorError() {
  return new RequestError(409, 'stale-approval-cursor');
}

function loadApprovalCursorAnchor(ctx, organization, requestId, now, audit) {
  // Resolve the exact requested cursor before any broader expiry pass.
  const row = loadRequest(ctx.db, organization, requestId);
  if (!row || typeof row.request_id !== 'string' ||
      !Number.isSafeInteger(row.issued_at)) {
    throw new RequestError(400, 'invalid-payload');
  }
  if (row.state !== 'pending' || row.approval_state !== 'pending') {
    throw staleApprovalCursorError();
  }
  const expired = expireRow(ctx.db, row, now, audit);
  const current = expired.row;
  if (expired.changed) {
    throw markTerminal(staleApprovalCursorError(), 'expired');
  }
  if (!current || current.state !== 'pending' || current.approval_state !== 'pending') {
    throw staleApprovalCursorError();
  }
  const eligibility = pendingRowEligibility(ctx, organization, current, now, audit);
  if (!eligibility.eligible) {
    const error = staleApprovalCursorError();
    if (eligibility.changed) markTerminal(error, 'revoked');
    throw error;
  }
  return current;
}

function expireRowsBounded(db, organization, now, audit, limit) {
  if (limit <= 0) return 0;
  const rows = db.prepare(`
    SELECT * FROM console_connection_request
    WHERE organization_id = ? AND state IN ('pending', 'approved')
      AND expires_at <= ?
    LIMIT ${limit}
  `).all(organization, now);
  for (const row of rows) {
    expireRow(db, row, now, audit);
  }
  return rows.length;
}

export function pendingConnectionPage(ctx, options = {}) {
  const { organization, now } = requireAdminContext(ctx);
  const audit = ctxAudit(ctx);
  const requestedAfter = options?.after ?? null;
  if (requestedAfter !== null && !validId(requestedAfter)) {
    throw new RequestError(400, 'invalid-payload');
  }
  let anchor = null;
  if (requestedAfter !== null) {
    anchor = loadApprovalCursorAnchor(ctx, organization, requestedAfter, now, audit);
  }
  const items = [];
  const returnedIds = [];
  let nextAfter = null;
  let hasCursor = anchor !== null;
  let cursorIssuedAt = anchor ? anchor.issued_at : null;
  let cursorRequestId = anchor ? anchor.request_id : null;
  let exhausted = false;
  let stopped = false;
  const advanceCursor = row => {
    hasCursor = true;
    cursorIssuedAt = row.issued_at;
    cursorRequestId = row.request_id;
  };
  while (!exhausted && !stopped) {
    // Continue finite ordered keyset queries of at most one page each until
    // an eligible row beyond the page proves continuation or rows run out.
    const rows = hasCursor
      ? ctx.db.prepare(`
          SELECT * FROM console_connection_request
          WHERE organization_id = ? AND state = 'pending' AND approval_state = 'pending'
            AND expires_at > ? AND (issued_at, request_id) > (?, ?)
          ORDER BY issued_at ASC, request_id ASC
          LIMIT ${PENDING_PAGE_LIMIT}
        `).all(organization, now, cursorIssuedAt, cursorRequestId)
      : ctx.db.prepare(`
          SELECT * FROM console_connection_request
          WHERE organization_id = ? AND state = 'pending' AND approval_state = 'pending'
            AND expires_at > ?
          ORDER BY issued_at ASC, request_id ASC
          LIMIT ${PENDING_PAGE_LIMIT}
        `).all(organization, now);
    if (rows.length === 0) {
      exhausted = true;
      break;
    }
    for (const row of rows) {
      if (!Number.isSafeInteger(row.issued_at) ||
          typeof row.request_id !== 'string') {
        throw new RequestError(503, 'unavailable');
      }
      if (hasCursor) {
        const strictlyAfter = row.issued_at > cursorIssuedAt ||
          (row.issued_at === cursorIssuedAt && row.request_id > cursorRequestId);
        if (!strictlyAfter) {
          stopped = true;
          break;
        }
      }
      if (!pendingRowEligible(ctx, organization, row, now, audit)) {
        advanceCursor(row);
        continue;
      }
      if (items.length < PENDING_PAGE_LIMIT) {
        items.push(connectionView(row));
        returnedIds.push(row.request_id);
        advanceCursor(row);
        continue;
      }
      while (returnedIds.length > 0 && !validId(returnedIds[returnedIds.length - 1])) {
        returnedIds.pop();
        items.pop();
      }
      if (returnedIds.length > 0) {
        nextAfter = returnedIds[returnedIds.length - 1];
        stopped = true;
        break;
      }
      items.push(connectionView(row));
      returnedIds.push(row.request_id);
      advanceCursor(row);
    }
    if (stopped) break;
    if (rows.length < PENDING_PAGE_LIMIT) exhausted = true;
  }
  // Fixed expiry cleanup budget independent of how many rows were scanned.
  expireRowsBounded(ctx.db, organization, now, audit, PENDING_SCAN_LIMIT);
  return { items, nextAfter };
}

export function pendingConnections(ctx) {
  const page = pendingConnectionPage(ctx);
  const items = page.items;
  Object.defineProperty(items, 'items', { value: items, enumerable: false });
  if (page.nextAfter !== null) {
    Object.defineProperty(items, 'nextAfter', {
      value: page.nextAfter,
      enumerable: false,
    });
  }
  return items;
}

export function connections(ctx, action, payload) {
  switch (action) {
    case 'connection.list': return listConnections(ctx, payload);
    case 'connection.request': return requestConnection(ctx, payload);
    case 'connection.status': return statusConnection(ctx, payload);
    case 'connection.cancel': return cancelConnection(ctx, payload);
    case 'connection.open': return openConnection(ctx, payload);
    case 'connection.release': return releaseConnection(ctx, payload);
    default: throw new RequestError(404, 'unknown-action');
  }
}
