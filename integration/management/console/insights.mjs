// Console insights domain: audit log listing/export and analytics derived from
// the live registry, fresh telemetry, and trusted session statistics.
// Runs inside the caller's transaction; this module never begins one.

import { RequestError } from '../server/http.mjs';
import { telemetry } from './telemetry.mjs';

const MAX_LIMIT = 1000;
const MAX_CELL_LENGTH = 4096;
const MAX_LIST_PAGES = 20;
const MAX_TELEMETRY_DEVICES = 100;
const MAX_FILTER_LENGTH = 256;

const VERSION_STATES = new Set(['met', 'below', 'unconfigured', 'unknown']);
const AUDIT_HEADER = Object.freeze([
  'id', 'at', 'actor', 'target', 'device', 'group', 'event', 'summary',
]);
const AUDIT_REQUIRED = Object.freeze(['from', 'to', 'limit']);
const AUDIT_OPTIONAL = new Set(['device', 'group', 'event', 'before']);
const AUDIT_ALLOWED = new Set([...AUDIT_REQUIRED, ...AUDIT_OPTIONAL]);

const AUDIT_ALIASES = Object.freeze({
  id: Object.freeze(['id']),
  org: Object.freeze(['org', 'organization_id', 'org_id']),
  actor: Object.freeze(['actor', 'actor_key', 'actor_hash']),
  at: Object.freeze(['at', 'created_at']),
  event: Object.freeze(['event', 'action']),
  target: Object.freeze(['target', 'target_id']),
  summary: Object.freeze(['summary', 'detail', 'message']),
});

function invalid() {
  return new RequestError(400, 'invalid-payload');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function hasNoKeys(value) {
  return isPlainObject(value) && Reflect.ownKeys(value).length === 0;
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validFilter(value) {
  return typeof value === 'string' &&
    value.length >= 1 &&
    value.length <= MAX_FILTER_LENGTH &&
    !/[\u0000-\u001f\u007f]/.test(value);
}

function parseAuditPayload(payload) {
  if (!isPlainObject(payload)) throw invalid();
  for (const key of Reflect.ownKeys(payload)) {
    if (typeof key !== 'string' || !AUDIT_ALLOWED.has(key)) throw invalid();
  }
  for (const key of AUDIT_REQUIRED) {
    if (!Object.hasOwn(payload, key)) throw invalid();
  }
  const { from, to, limit } = payload;
  if (!validTimestamp(from) || !validTimestamp(to) || from > to) throw invalid();
  if (!Number.isSafeInteger(limit) || limit < 1 || limit > MAX_LIMIT) throw invalid();
  const parsed = { from, to, limit };
  for (const key of ['device', 'group', 'event']) {
    if (Object.hasOwn(payload, key)) {
      if (!validFilter(payload[key])) throw invalid();
      parsed[key] = payload[key];
    }
  }
  if (Object.hasOwn(payload, 'before')) {
    if (!validTimestamp(payload.before)) throw invalid();
    parsed.before = payload.before;
  }
  return parsed;
}

function requireAdmin(ctx) {
  if (ctx === null || typeof ctx !== 'object') {
    throw new RequestError(503, 'unavailable');
  }
  if (typeof ctx.requireAdmin === 'function') {
    ctx.requireAdmin();
  } else if (ctx.admin !== true) {
    throw new RequestError(403, 'forbidden');
  }
  if (ctx.admin === false) throw new RequestError(403, 'forbidden');
}

function timestampOf(ctx) {
  const now = ctx?.now;
  if (!Number.isSafeInteger(now) || now < 0) {
    throw new RequestError(400, 'invalid-time');
  }
  return now;
}

function organizationId(ctx) {
  const sessionId = ctx?.session?.organization?.id;
  if (typeof sessionId === 'string' && sessionId.length > 0 && sessionId.length <= 256) {
    return sessionId;
  }
  const configId = ctx?.config?.organization?.id;
  if (typeof configId === 'string' && configId.length > 0 && configId.length <= 256) {
    return configId;
  }
  throw new RequestError(503, 'unavailable');
}

function databaseOf(ctx, needExec = false) {
  const db = ctx?.db;
  if (!db || typeof db.prepare !== 'function' || (needExec && typeof db.exec !== 'function')) {
    throw new RequestError(503, 'unavailable');
  }
  return db;
}

function mapRegistryError(error) {
  if (error instanceof RequestError) return error;
  if (error &&
      Number.isInteger(error.status) &&
      typeof error.code === 'string' &&
      /^[a-z0-9]+(?:-[a-z0-9]+)*$/.test(error.code)) {
    return new RequestError(error.status, error.code);
  }
  return new RequestError(503, 'unavailable');
}

function callRegistry(operation) {
  try {
    return operation();
  } catch (error) {
    throw mapRegistryError(error);
  }
}

function normalizeGroup(raw) {
  if (!isPlainObject(raw)) return null;
  if (typeof raw.id !== 'string' || raw.id.length === 0 || raw.id.length > MAX_FILTER_LENGTH) {
    return null;
  }
  const label = typeof raw.label === 'string' && raw.label.length > 0 ? raw.label : raw.id;
  return { id: raw.id, label };
}

function normalizeDevice(item) {
  if (!isPlainObject(item) ||
      typeof item.id !== 'string' ||
      item.id.length === 0 ||
      item.id.length > MAX_FILTER_LENGTH) {
    throw new RequestError(503, 'unavailable');
  }
  const versionTarget = item.versionTarget;
  const versionState = isPlainObject(versionTarget) && VERSION_STATES.has(versionTarget.state)
    ? versionTarget.state
    : 'unknown';
  const reportState = typeof item.reportState === 'string' && item.reportState.length > 0
    ? item.reportState
    : 'unknown';
  return {
    id: item.id,
    group: normalizeGroup(item.group),
    reportState,
    reportSuspended: item.reportSuspended === true,
    versionState,
  };
}

function scopedDeviceList(ctx) {
  const registry = ctx.registry;
  if (!registry || typeof registry.list !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  const expectedScope = ctx.session?.scopeRevision ?? ctx.sessionRevision;
  if (expectedScope === undefined || expectedScope === null || expectedScope === '') {
    throw new RequestError(503, 'unavailable');
  }
  const devices = new Map();
  const seenCursors = new Set();
  let cursor = '';
  let page = 0;
  for (;;) {
    if (page >= MAX_LIST_PAGES) throw new RequestError(503, 'unavailable');
    const params = new URLSearchParams({ limit: '100' });
    if (cursor !== '') params.set('cursor', cursor);
    const result = callRegistry(() => registry.list(ctx.member, params));
    if (!isPlainObject(result) || !Array.isArray(result.items)) {
      throw new RequestError(503, 'unavailable');
    }
    if (result.scopeRevision === undefined || result.scopeRevision === null) {
      throw new RequestError(503, 'unavailable');
    }
    if (result.scopeRevision !== expectedScope) {
      throw new RequestError(409, 'stale-scope');
    }
    for (const item of result.items) {
      const device = normalizeDevice(item);
      devices.set(device.id, device);
    }
    const rawNext = result.nextCursor;
    if (rawNext === null || rawNext === undefined || rawNext === '') break;
    if (typeof rawNext !== 'string') throw new RequestError(503, 'unavailable');
    if (seenCursors.has(rawNext)) throw new RequestError(503, 'unavailable');
    seenCursors.add(rawNext);
    cursor = rawNext;
    page += 1;
  }
  const list = [...devices.values()];
  const byId = new Map();
  const groups = new Map();
  for (const device of list) {
    byId.set(device.id, device);
    if (device.group) {
      if (!groups.has(device.group.id)) groups.set(device.group.id, device.group);
    }
  }
  return { list, byId, groups };
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function auditShape(db) {
  let columns;
  try {
    columns = db.prepare('PRAGMA table_info(console_audit)').all();
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!Array.isArray(columns) || columns.length === 0) return null;
  const byLower = new Map();
  for (const column of columns) {
    if (typeof column?.name === 'string') byLower.set(column.name.toLowerCase(), column.name);
  }
  const shape = {};
  for (const [key, candidates] of Object.entries(AUDIT_ALIASES)) {
    const found = candidates.find(candidate => byLower.has(candidate));
    if (found === undefined) return null;
    shape[key] = byLower.get(found);
  }
  return shape;
}

function mapAuditRow(row, scope) {
  const id = row?.row_id;
  const at = row?.row_at;
  const actor = row?.row_actor;
  const target = row?.row_target;
  const event = row?.row_event;
  const summary = row?.row_summary;
  if (!Number.isSafeInteger(id) || !Number.isSafeInteger(at) ||
      typeof actor !== 'string' || typeof target !== 'string' ||
      typeof event !== 'string' || typeof summary !== 'string') {
    throw new RequestError(503, 'unavailable');
  }
  let device = null;
  let group = null;
  if (scope) {
    const resolved = scope.byId.get(target);
    if (resolved) {
      device = resolved.id;
      group = resolved.group ? resolved.group.id : null;
    } else if (scope.groups.has(target)) {
      group = target;
    }
  }
  return { id, at, actor, target, device, group, event, summary };
}

function queryAuditRows(ctx, db, shape, organization, payload) {
  const idColumn = `a.${quoteIdent(shape.id)}`;
  const orgColumn = `a.${quoteIdent(shape.org)}`;
  const actorColumn = `a.${quoteIdent(shape.actor)}`;
  const atColumn = `a.${quoteIdent(shape.at)}`;
  const eventColumn = `a.${quoteIdent(shape.event)}`;
  const targetColumn = `a.${quoteIdent(shape.target)}`;
  const summaryColumn = `a.${quoteIdent(shape.summary)}`;
  const where = [];
  const parameters = [];
  where.push(`${orgColumn} = ?`);
  parameters.push(organization);
  where.push(`${atColumn} >= ?`, `${atColumn} <= ?`);
  parameters.push(payload.from, payload.to);
  if (payload.event !== undefined) {
    where.push(`${eventColumn} = ?`);
    parameters.push(payload.event);
  }
  if (payload.before !== undefined) {
    where.push(`${idColumn} < ?`);
    parameters.push(payload.before);
  }
  let scope = null;
  let empty = false;
  if (payload.device !== undefined || payload.group !== undefined) {
    scope = scopedDeviceList(ctx);
    if (payload.device !== undefined) {
      if (!scope.byId.has(payload.device)) {
        empty = true;
      } else {
        where.push(`${targetColumn} = ?`);
        parameters.push(payload.device);
      }
    }
    if (payload.group !== undefined) {
      if (!scope.groups.has(payload.group)) {
        empty = true;
      } else {
        const targets = [payload.group];
        for (const device of scope.list) {
          if (device.group && device.group.id === payload.group && device.id !== payload.group) {
            targets.push(device.id);
          }
        }
        where.push(`${targetColumn} IN (${targets.map(() => '?').join(', ')})`);
        parameters.push(...targets);
      }
    }
  }
  if (empty) return { items: [], next: null };
  let rows;
  try {
    rows = db.prepare(
      `SELECT ${idColumn} AS row_id,
              ${atColumn} AS row_at,
              ${actorColumn} AS row_actor,
              ${targetColumn} AS row_target,
              ${eventColumn} AS row_event,
              ${summaryColumn} AS row_summary
       FROM console_audit a
       WHERE ${where.join(' AND ')}
       ORDER BY ${atColumn} DESC, ${idColumn} DESC
       LIMIT ?`,
    ).all(...parameters, payload.limit + 1);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!Array.isArray(rows)) throw new RequestError(503, 'unavailable');
  const hasMore = rows.length > payload.limit;
  const selected = hasMore ? rows.slice(0, payload.limit) : rows;
  if (scope === null && selected.length > 0) scope = scopedDeviceList(ctx);
  const items = selected.map(row => mapAuditRow(row, scope));
  const next = hasMore && items.length > 0 ? items[items.length - 1].id : null;
  return { items, next };
}

function csvCell(value) {
  if (value === null || value === undefined) return '';
  let text = typeof value === 'string' ? value : String(value);
  if (text.length > MAX_CELL_LENGTH) {
    text = text.slice(0, MAX_CELL_LENGTH);
    const last = text.charCodeAt(text.length - 1);
    if (last >= 0xd800 && last <= 0xdbff) text = text.slice(0, -1);
  }
  text = text.replace(/[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f-\u009f]/g, '');
  if (/^[\t\r\n]/.test(text) || /^\s*[=+\-@]/.test(text)) {
    text = `'${text}`;
  }
  if (/[",\r\n]/.test(text)) {
    text = `"${text.replaceAll('"', '""')}"`;
  }
  return text;
}

function auditList(ctx, payload) {
  const parsed = parseAuditPayload(payload);
  const now = timestampOf(ctx);
  const organization = organizationId(ctx);
  const db = databaseOf(ctx);
  const shape = auditShape(db);
  if (!shape) return { items: [], next: null, asOf: now };
  const { items, next } = queryAuditRows(ctx, db, shape, organization, parsed);
  return { items, next, asOf: now };
}

function auditExport(ctx, payload) {
  const parsed = parseAuditPayload(payload);
  const now = timestampOf(ctx);
  const organization = organizationId(ctx);
  const db = databaseOf(ctx);
  const shape = auditShape(db);
  if (!shape) {
    return { csv: AUDIT_HEADER.join(','), asOf: now, count: 0 };
  }
  const { items } = queryAuditRows(ctx, db, shape, organization, parsed);
  const lines = [AUDIT_HEADER.join(',')];
  for (const item of items) {
    lines.push([
      item.id, item.at, item.actor, item.target,
      item.device, item.group, item.event, item.summary,
    ].map(csvCell).join(','));
  }
  return { csv: lines.join('\r\n'), asOf: now, count: items.length };
}

function countValue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function parseSessionStats(raw) {
  if (!isPlainObject(raw)) return { groups: null, participants: null };
  if (isPlainObject(raw.sessions)) {
    const nested = raw.sessions;
    const groups = countValue(nested.groups ?? nested.groupSessions);
    const participants = countValue(nested.participants ?? nested.groupParticipants);
    return { groups, participants };
  }
  let groups = countValue(raw.groups);
  if (groups === null) groups = countValue(raw.groupSessions);
  if (groups === null) groups = countValue(raw.sessions);
  const participants = countValue(raw.participants ?? raw.groupParticipants);
  return { groups, participants };
}

function analyticsRead(ctx, payload) {
  if (!hasNoKeys(payload)) throw invalid();
  const now = timestampOf(ctx);
  organizationId(ctx);
  databaseOf(ctx, true);
  const scope = scopedDeviceList(ctx);
  let met = 0;
  let total = 0;
  let unknown = 0;
  let stale = false;
  const departments = new Map();
  for (const device of scope.list) {
    total += 1;
    if (device.versionState === 'met') met += 1;
    else if (device.versionState === 'unknown') unknown += 1;
    if (device.reportState !== 'normal' || device.reportSuspended) stale = true;
    if (!device.group) continue;
    let department = departments.get(device.group.id);
    if (!department) {
      department = {
        id: device.group.id,
        label: device.group.label,
        normal: 0,
        total: 0,
        unknown: 0,
      };
      departments.set(device.group.id, department);
    }
    department.total += 1;
    if (device.reportState === 'normal' && !device.reportSuspended) department.normal += 1;
    else if (device.reportState === 'unknown') department.unknown += 1;
  }
  const departmentList = [...departments.values()].sort((left, right) => {
    if (left.label < right.label) return -1;
    if (left.label > right.label) return 1;
    if (left.id < right.id) return -1;
    if (left.id > right.id) return 1;
    return 0;
  });

  let rttSum = 0;
  let samples = 0;
  if (scope.list.length > MAX_TELEMETRY_DEVICES) stale = true;
  for (const device of scope.list.slice(0, MAX_TELEMETRY_DEVICES)) {
    let reading;
    try {
      reading = telemetry(ctx, 'telemetry.read', { id: device.id });
    } catch {
      stale = true;
      continue;
    }
    if (!isPlainObject(reading)) {
      stale = true;
      continue;
    }
    if (reading.stale === true) {
      stale = true;
      continue;
    }
    if (reading.error !== null && reading.error !== undefined && reading.error !== '') {
      stale = true;
      continue;
    }
    if (reading.route !== 'relay') continue;
    const rtt = reading.rttMs;
    if (!Number.isSafeInteger(rtt) || rtt < 0) continue;
    rttSum += rtt;
    samples += 1;
  }

  let sessions = { groups: null, participants: null };
  if (ctx.registry && typeof ctx.registry.consoleSessionStats === 'function') {
    let raw = null;
    try {
      raw = ctx.registry.consoleSessionStats(ctx.member);
    } catch {
      stale = true;
      raw = null;
    }
    sessions = parseSessionStats(raw);
  }

  return {
    asOf: now,
    version: { met, total, unknown },
    relay: { meanMs: samples === 0 ? null : rttSum / samples, samples },
    sessions,
    departments: departmentList,
    stale,
  };
}

export function insights(ctx, action, payload) {
  requireAdmin(ctx);
  let result;
  if (action === 'audit.list') {
    result = auditList(ctx, payload);
  } else if (action === 'audit.export') {
    result = auditExport(ctx, payload);
  } else if (action === 'analytics.read') {
    result = analyticsRead(ctx, payload);
  } else {
    throw new RequestError(404, 'unknown-action');
  }
  requireAdmin(ctx);
  return result;
}
