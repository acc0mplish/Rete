// Console approval domain. Runs synchronously inside the gateway transaction.
// Decisions and revocations require fresh MFA; reads are scoped to the
// organization and currently eligible devices.

import { createHash } from 'node:crypto';
import { RequestError } from '../server/http.mjs';
import * as connection from './connections.mjs';

const FRESH_MFA_WINDOW_MS = 300_000;
const ID_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;
const BINDING_PATTERN = /^[A-Za-z0-9_-]{1,128}$/;
const SITE_PATTERN = /^[\p{L}\p{M}\p{N} _-]{1,64}$/u;
const MAX_COUNTER = Number.MAX_SAFE_INTEGER;
const CONTROL = /[\u0000-\u001f\u007f]/;
const HISTORY_LIMIT = 40;
const HISTORY_SCAN_LIMIT = 500;
const PENDING_JOIN_LIMIT = 100;
const URL_ENV = Object.freeze([
  ['enrollUrl', 'RETE_CONSOLE_MFA_ENROLL_URL'],
  ['recoveryUrl', 'RETE_CONSOLE_MFA_RECOVERY_URL'],
  ['vaultUrl', 'RETE_CONSOLE_VAULT_URL'],
]);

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

function safeLabel(value) {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (trimmed.length === 0 || trimmed.length > 128 || CONTROL.test(trimmed)) return null;
  return trimmed;
}

function firstString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function computeActorKey(id, issuer, subject) {
  return createHash('sha256')
    .update(JSON.stringify([id, issuer, subject]))
    .digest('hex');
}

function requireAdmin(ctx) {
  if (!ctx || typeof ctx !== 'object' || Array.isArray(ctx) ||
      typeof ctx.requireAdmin !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  ctx.requireAdmin();
  if (ctx.admin !== true) throw new RequestError(403, 'forbidden');
  if (!ctx.member || typeof ctx.member !== 'object' ||
      typeof ctx.member.id !== 'string' || ctx.member.id.length === 0) {
    throw new RequestError(401, 'unauthenticated');
  }
  if (!Number.isSafeInteger(ctx.now) || ctx.now < 0) {
    throw new RequestError(400, 'invalid-time');
  }
  if (!ctx.db || typeof ctx.db.prepare !== 'function' || typeof ctx.db.exec !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  const organization = ctx.config?.organization?.id;
  if (typeof organization !== 'string' || organization.length < 1 || organization.length > 64) {
    throw new RequestError(400, 'invalid-config');
  }
  if (typeof ctx.actorKey !== 'string' || ctx.actorKey.length === 0 || ctx.actorKey.length > 256) {
    throw new RequestError(401, 'unauthenticated');
  }
  return { organization, now: ctx.now, actorKey: ctx.actorKey };
}

function stepUpState(ctx) {
  const stepUp = ctx?.stepUp;
  if (!stepUp || typeof stepUp !== 'object' || Array.isArray(stepUp)) {
    return { verified: false, expiresAt: null };
  }
  const expiresAt = Number.isSafeInteger(stepUp.expiresAt) ? stepUp.expiresAt : null;
  const verified = stepUp.verified === true && expiresAt !== null &&
    expiresAt > ctx.now && expiresAt <= ctx.now + FRESH_MFA_WINDOW_MS;
  return { verified, expiresAt };
}

function requireFreshMfa(ctx) {
  const status = stepUpState(ctx);
  if (!status.verified) throw new RequestError(403, 'fresh-mfa-required');
}

function trustedHttpsUrl(raw) {
  if (typeof raw !== 'string') return null;
  const value = raw.trim();
  if (value.length === 0 || value.length > 2048 || /[\u0000-\u0020\u007f]/.test(value)) {
    return null;
  }
  if (value.includes('?') || value.includes('#') || /^https:\/\/[^/?#]*@/i.test(value)) {
    return null;
  }
  let url;
  try {
    url = new URL(value);
  } catch {
    return null;
  }
  if (url.protocol !== 'https:' || url.hostname.length === 0) return null;
  if (url.username !== '' || url.password !== '') return null;
  if (url.search !== '' || url.hash !== '') return null;
  return value;
}

function providerLinks() {
  const links = {};
  for (const [key, environment] of URL_ENV) {
    const value = trustedHttpsUrl(process.env[environment]);
    links[key] = value;
  }
  return links;
}

function memberActorIndex(ctx) {
  const labels = new Map();
  const known = new Set();
  const members = Array.isArray(ctx.config?.members) ? ctx.config.members : [];
  for (const member of members) {
    if (!isPlainObject(member) || typeof member.id !== 'string' || member.id.length === 0) {
      continue;
    }
    const issuer = firstString(member.issuer, member.iss, member.oidcIssuer,
      member.oidc?.issuer, ctx.config?.oidc?.issuer, ctx.config?.issuer);
    const subject = firstString(member.subject, member.sub, member.oidcSubject,
      member.oidc?.subject);
    if (issuer === null || subject === null) continue;
    const key = computeActorKey(member.id, issuer, subject);
    known.add(key);
    const label = safeLabel(member.label) ?? safeLabel(member.name) ??
      safeLabel(member.displayName) ?? safeLabel(member.display);
    if (label !== null && !labels.has(key)) labels.set(key, label);
  }
  return { labels, known };
}

function targetName(ctx, id, cache) {
  if (cache.has(id)) return cache.get(id);
  let name = null;
  const registry = ctx?.registry;
  if (registry && typeof registry.detail === 'function') {
    try {
      const detail = registry.detail(ctx.member, id);
      name = safeLabel(detail?.device?.name);
    } catch {
      name = null;
    }
  }
  cache.set(id, name);
  return name;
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

function canRevokeRow(row, actorKey) {
  return row.approval_state === 'approved' &&
    (row.state === 'pending' || row.state === 'approved') &&
    typeof row.approver_key === 'string' && row.approver_key === actorKey &&
    row.approver_key !== row.operator_key && row.operator_key !== actorKey;
}

function loadPendingMetadata(db, organization, requestIds) {
  const map = new Map();
  const unique = [];
  for (const id of requestIds) {
    if (typeof id === 'string' && id.length > 0 && !unique.includes(id)) unique.push(id);
    if (unique.length >= PENDING_JOIN_LIMIT) break;
  }
  if (unique.length === 0) return map;
  const placeholders = unique.map(() => '?').join(', ');
  const rows = db.prepare(`
    SELECT request_id, operator_key, approver_key, state, approval_state, expires_at
    FROM console_connection_request
    WHERE organization_id = ? AND request_id IN (${placeholders})
    LIMIT ${PENDING_JOIN_LIMIT}
  `).all(organization, ...unique);
  for (const row of rows) map.set(row.request_id, row);
  return map;
}

function pendingMetadataValid(row, view, now) {
  return isPlainObject(row) &&
    row.request_id === view.requestId &&
    typeof row.operator_key === 'string' && row.operator_key.length > 0 &&
    row.operator_key.length <= 256 &&
    row.state === 'pending' &&
    row.approval_state === 'pending' &&
    Number.isSafeInteger(row.expires_at) && row.expires_at > now &&
    row.expires_at === view.expiresAt;
}

function registryAccessError(error) {
  if (error instanceof RequestError) return error;
  if (typeof error?.status === 'number' && typeof error?.code === 'string' &&
      error.code.length > 0) {
    return new RequestError(error.status, error.code);
  }
  return new RequestError(503, 'unavailable');
}

function loadDeviceRecord(ctx, id) {
  const registry = ctx?.registry;
  if (!registry || typeof registry.consoleDevice !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  try {
    return registry.consoleDevice(ctx.member, id);
  } catch (error) {
    const mapped = registryAccessError(error);
    if ([401, 403, 404].includes(mapped.status)) return null;
    throw mapped;
  }
}

function validDeviceRecord(record, id) {
  return isPlainObject(record) && record.id === id &&
    typeof record.site === 'string' && SITE_PATTERN.test(record.site) &&
    Number.isSafeInteger(record.generation) && record.generation >= 1 &&
    typeof record.binding === 'string' && BINDING_PATTERN.test(record.binding) &&
    Number.isSafeInteger(record.sequence) && record.sequence >= 0 &&
    record.sequence <= MAX_COUNTER &&
    typeof record.hasReport === 'boolean' &&
    typeof record.suspended === 'boolean';
}

function historyEligible(ctx, row, cache) {
  let record;
  if (cache.has(row.device_id)) {
    record = cache.get(row.device_id);
  } else {
    record = loadDeviceRecord(ctx, row.device_id);
    if (!validDeviceRecord(record, row.device_id)) record = null;
    cache.set(row.device_id, record);
  }
  if (record === null || record.suspended) return false;
  return row.binding === record.binding && row.generation === record.generation;
}

function buildList(ctx) {
  const { organization, actorKey, now } = requireAdmin(ctx);
  const { labels, known } = memberActorIndex(ctx);
  const targets = new Map();
  const pending = connection.pendingConnections(ctx);
  const metadata = loadPendingMetadata(ctx.db, organization,
    pending.map(item => item?.requestId));
  const items = [];
  for (const view of pending) {
    const row = metadata.get(view.requestId) ?? null;
    const valid = pendingMetadataValid(row, view, now);
    const own = row !== null && row.operator_key === actorKey;
    const requesterKnown = valid && known.has(row.operator_key);
    const independent = valid && row.operator_key !== actorKey;
    items.push({
      ...view,
      requester: row !== null ? (labels.get(row.operator_key) ?? null) : null,
      own,
      target: targetName(ctx, view.id, targets),
      canDecide: independent && requesterKnown,
      canReject: independent,
      canRevoke: row !== null && canRevokeRow(row, actorKey),
    });
  }
  const devices = new Map();
  const history = [];
  const pushHistoryRow = (row) => {
    const own = row.operator_key === actorKey;
    history.push({
      ...connectionView(row),
      requester: labels.get(row.operator_key) ?? null,
      own,
      target: targetName(ctx, row.device_id, targets),
      canDecide: false,
      canReject: false,
      canRevoke: canRevokeRow(row, actorKey),
    });
  };
  const historyColumns = `request_id, device_id, binding, generation, mode, client,
    operator_key, approver_key, state, consent_state, approval_state, issued_at,
    expires_at, updated_at, reason`;
  const activeRows = ctx.db.prepare(`
    SELECT ${historyColumns}
    FROM console_connection_request
    WHERE organization_id = ?
      AND approval_state = 'approved'
      AND state IN ('pending', 'approved')
    ORDER BY updated_at DESC, issued_at DESC, request_id DESC
  `).all(organization);
  for (const row of activeRows) {
    if (!historyEligible(ctx, row, devices)) continue;
    pushHistoryRow(row);
  }
  const terminalRows = ctx.db.prepare(`
    SELECT ${historyColumns}
    FROM console_connection_request
    WHERE organization_id = ?
      AND state IN ('expired', 'revoked', 'rejected', 'cancelled', 'released')
    ORDER BY updated_at DESC, issued_at DESC, request_id DESC
    LIMIT ${HISTORY_SCAN_LIMIT}
  `).all(organization);
  let terminalCount = 0;
  for (const row of terminalRows) {
    if (terminalCount >= HISTORY_LIMIT) break;
    if (!historyEligible(ctx, row, devices)) continue;
    pushHistoryRow(row);
    terminalCount += 1;
  }
  const status = stepUpState(ctx);
  return {
    verified: status.verified,
    expiresAt: status.expiresAt,
    now: ctx.now,
    items,
    history,
    ...providerLinks(),
  };
}

function listApproval(ctx, payload) {
  requireAdmin(ctx);
  if (!hasExactKeys(payload, [])) throw new RequestError(400, 'invalid-payload');
  return buildList(ctx);
}

function decideApproval(ctx, payload) {
  const { organization } = requireAdmin(ctx);
  if (!hasExactKeys(payload, ['requestId', 'allow']) ||
      !validId(payload.requestId) || typeof payload.allow !== 'boolean') {
    throw new RequestError(400, 'invalid-payload');
  }
  requireFreshMfa(ctx);
  if (payload.allow) {
    const request = ctx.db.prepare(`
      SELECT operator_key FROM console_connection_request
      WHERE organization_id = ? AND request_id = ?
    `).get(organization, payload.requestId);
    if (request !== undefined) {
      const { known } = memberActorIndex(ctx);
      if (typeof request.operator_key !== 'string' ||
          !known.has(request.operator_key)) {
        throw new RequestError(403, 'forbidden');
      }
    }
  }
  if (typeof connection.decideConnection !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  connection.decideConnection(ctx, {
    requestId: payload.requestId,
    allow: payload.allow,
  });
  return buildList(ctx);
}

function revokeApproval(ctx, payload) {
  requireAdmin(ctx);
  if (!hasExactKeys(payload, ['requestId']) || !validId(payload.requestId)) {
    throw new RequestError(400, 'invalid-payload');
  }
  requireFreshMfa(ctx);
  if (typeof connection.revokeApproval !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  connection.revokeApproval(ctx, { requestId: payload.requestId });
  return buildList(ctx);
}

export function approval(ctx, action, payload) {
  switch (action) {
    case 'approval.list': return listApproval(ctx, payload);
    case 'approval.decide': return decideApproval(ctx, payload);
    case 'approval.revoke': return revokeApproval(ctx, payload);
    default: throw new RequestError(404, 'unknown-action');
  }
}
