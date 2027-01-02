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
const UNASSIGNED_DEPARTMENT_ID = 'unassigned';
const UNASSIGNED_DEPARTMENT_LABEL = 'Unassigned';

const VERSION_STATES = new Set(['met', 'below', 'unconfigured', 'unknown']);
const AUDIT_HEADER = Object.freeze([
  'id', 'at', 'actor', 'target', 'device', 'group', 'event', 'summary',
]);
const AUDIT_REQUIRED = Object.freeze(['from', 'to', 'limit']);
const AUDIT_OPTIONAL = new Set(['device', 'group', 'event', 'before', 'beforeKind']);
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
const AUDIT_GROUP_ALIASES = Object.freeze(['group_id', 'groupid']);
const POLICY_EVENTS = Object.freeze(['policy.publish', 'policy.rollback']);
const POLICY_EVENT_SET = new Set(POLICY_EVENTS);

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
  if (Object.hasOwn(payload, 'beforeKind')) {
    if (payload.beforeKind !== 'id' || !Object.hasOwn(payload, 'before')) {
      throw invalid();
    }
    parsed.beforeKind = payload.beforeKind;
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

function normalizeSiteId(raw) {
  if (typeof raw === 'string' && raw.length > 0 && raw.length <= MAX_FILTER_LENGTH) {
    return raw;
  }
  if (isPlainObject(raw) &&
      typeof raw.id === 'string' &&
      raw.id.length > 0 &&
      raw.id.length <= MAX_FILTER_LENGTH) {
    return raw.id;
  }
  return null;
}

function normalizeDepartment(raw) {
  if (raw === undefined || raw === null) return null;
  if (!isPlainObject(raw)) throw new RequestError(503, 'unavailable');
  for (const key of Reflect.ownKeys(raw)) {
    if (key !== 'id' && key !== 'label') throw new RequestError(503, 'unavailable');
  }
  if (typeof raw.id !== 'string' ||
      raw.id.length === 0 ||
      raw.id.length > MAX_FILTER_LENGTH ||
      raw.id === UNASSIGNED_DEPARTMENT_ID) {
    throw new RequestError(503, 'unavailable');
  }
  if (typeof raw.label !== 'string' ||
      raw.label.length === 0 ||
      raw.label.length > MAX_FILTER_LENGTH) {
    throw new RequestError(503, 'unavailable');
  }
  return { id: raw.id, label: raw.label };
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
    department: normalizeDepartment(item.department),
    group: normalizeGroup(item.group),
    reportState,
    reportSuspended: item.reportSuspended === true,
    siteId: normalizeSiteId(item.site),
    versionState,
  };
}

function collectOutageSites(collection, sites) {
  let outages;
  if (Array.isArray(collection)) {
    outages = collection;
  } else if (isPlainObject(collection)) {
    if (collection.outages === undefined) return;
    if (!Array.isArray(collection.outages)) {
      throw new RequestError(503, 'unavailable');
    }
    outages = collection.outages;
  } else {
    throw new RequestError(503, 'unavailable');
  }
  for (const outage of outages) {
    if (!isPlainObject(outage) || !isPlainObject(outage.site)) {
      throw new RequestError(503, 'unavailable');
    }
    const siteId = normalizeSiteId(outage.site);
    if (siteId === null) throw new RequestError(503, 'unavailable');
    sites.add(siteId);
  }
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
  const outageSites = new Set();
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
    if (result.collection !== undefined) {
      collectOutageSites(result.collection, outageSites);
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
  const departmentLabels = new Map();
  for (const device of list) {
    if (device.siteId !== null && outageSites.has(device.siteId)) {
      device.outage = true;
    }
    byId.set(device.id, device);
    if (device.group) {
      if (!groups.has(device.group.id)) groups.set(device.group.id, device.group);
    }
    if (device.department) {
      const knownLabel = departmentLabels.get(device.department.id);
      if (knownLabel === undefined) {
        departmentLabels.set(device.department.id, device.department.label);
      } else if (knownLabel !== device.department.label) {
        throw new RequestError(503, 'unavailable');
      }
    }
  }
  return { list, byId, groups, outageSites };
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
  const groupFound = AUDIT_GROUP_ALIASES.find(candidate => byLower.has(candidate));
  shape.group = groupFound === undefined ? null : byLower.get(groupFound);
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
  const storedGroup = typeof row?.row_group === 'string' && row.row_group.length > 0
    ? row.row_group
    : null;
  let device = null;
  let group = null;
  if (scope) {
    if (POLICY_EVENT_SET.has(event)) {
      if (storedGroup !== null && scope.groups.has(storedGroup)) {
        group = storedGroup;
      }
    } else {
      const resolved = scope.byId.get(target);
      if (resolved) {
        device = resolved.id;
        group = resolved.group ? resolved.group.id : null;
      } else if (scope.groups.has(target)) {
        group = target;
      }
    }
  }
  return { id, at, actor, target, device, group, event, summary };
}

function auditColumns(shape) {
  return {
    id: `a.${quoteIdent(shape.id)}`,
    org: `a.${quoteIdent(shape.org)}`,
    actor: `a.${quoteIdent(shape.actor)}`,
    at: `a.${quoteIdent(shape.at)}`,
    event: `a.${quoteIdent(shape.event)}`,
    target: `a.${quoteIdent(shape.target)}`,
    summary: `a.${quoteIdent(shape.summary)}`,
    group: shape.group ? `a.${quoteIdent(shape.group)}` : null,
  };
}

function buildAuditFilters(ctx, shape, organization, payload) {
  const columns = auditColumns(shape);
  const where = [];
  const parameters = [];
  where.push(`${columns.org} = ?`);
  parameters.push(organization);
  where.push(`${columns.at} >= ?`, `${columns.at} <= ?`);
  parameters.push(payload.from, payload.to);
  if (payload.event !== undefined) {
    where.push(`${columns.event} = ?`);
    parameters.push(payload.event);
  }
  let scope = null;
  let empty = false;
  if (payload.device !== undefined || payload.group !== undefined) {
    scope = scopedDeviceList(ctx);
    const policyPlaceholders = POLICY_EVENTS.map(() => '?').join(', ');
    if (payload.device !== undefined) {
      if (!scope.byId.has(payload.device)) {
        empty = true;
      } else {
        where.push(
          `${columns.target} = ? AND ${columns.event} NOT IN (${policyPlaceholders})`,
        );
        parameters.push(payload.device, ...POLICY_EVENTS);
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
        const targetPlaceholders = targets.map(() => '?').join(', ');
        const nonPolicyMatch =
          `(${columns.event} NOT IN (${policyPlaceholders})` +
          ` AND ${columns.target} IN (${targetPlaceholders}))`;
        if (columns.group) {
          where.push(
            `(${nonPolicyMatch} OR` +
            ` (${columns.event} IN (${policyPlaceholders})` +
            ` AND ${columns.group} = ?))`,
          );
          parameters.push(
            ...POLICY_EVENTS, ...targets, ...POLICY_EVENTS, payload.group,
          );
        } else {
          where.push(nonPolicyMatch);
          parameters.push(...POLICY_EVENTS, ...targets);
        }
      }
    }
  }
  return { columns, where, parameters, scope, empty };
}

function anchorTimestamp(db, columns, scopedWhere, scopedParameters, id) {
  let anchor;
  try {
    anchor = db.prepare(
      `SELECT ${columns.at} AS anchor_at
       FROM console_audit a
       WHERE ${scopedWhere.join(' AND ')} AND ${columns.id} = ?`,
    ).get(...scopedParameters, id);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (anchor === undefined || anchor === null) {
    throw new RequestError(409, 'stale-cursor');
  }
  const at = anchor.anchor_at;
  if (!Number.isSafeInteger(at) || at < 0) {
    throw new RequestError(503, 'unavailable');
  }
  return at;
}

function addBeforeFilter(
  db, columns, organization, scopedWhere, scopedParameters, payload, where, parameters,
) {
  if (payload.before === undefined) return;
  if (payload.beforeKind !== 'id' && payload.before >= 1_000_000_000_000) {
    let maxRow;
    try {
      maxRow = db.prepare(
        `SELECT MAX(${columns.id}) AS max_id FROM console_audit a WHERE ${columns.org} = ?`,
      ).get(organization);
    } catch {
      throw new RequestError(503, 'unavailable');
    }
    const maxId = Number.isSafeInteger(maxRow?.max_id) ? maxRow.max_id : 0;
    if (payload.before > maxId) {
      where.push(`${columns.at} < ?`);
      parameters.push(payload.before);
      return;
    }
  }
  const anchorAt = anchorTimestamp(
    db, columns, scopedWhere, scopedParameters, payload.before,
  );
  where.push(
    `(${columns.at} < ? OR (${columns.at} = ? AND ${columns.id} < ?))`,
  );
  parameters.push(anchorAt, anchorAt, payload.before);
}

function auditAggregates(db, columns, where, parameters) {
  let countRow;
  let eventRows;
  try {
    countRow = db.prepare(
      `SELECT COUNT(*) AS count
       FROM console_audit a
       WHERE ${where.join(' AND ')}`,
    ).get(...parameters);
    eventRows = db.prepare(
      `SELECT ${columns.event} AS event, COUNT(*) AS count
       FROM console_audit a
       WHERE ${where.join(' AND ')}
       GROUP BY ${columns.event}
       ORDER BY COUNT(*) DESC, ${columns.event} ASC`,
    ).all(...parameters);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  const total = countRow?.count;
  if (!Number.isSafeInteger(total) || total < 0) {
    throw new RequestError(503, 'unavailable');
  }
  if (!Array.isArray(eventRows)) throw new RequestError(503, 'unavailable');
  const events = eventRows.map(row => {
    if (row === null || typeof row !== 'object' ||
        typeof row.event !== 'string' ||
        !Number.isSafeInteger(row.count) || row.count < 0) {
      throw new RequestError(503, 'unavailable');
    }
    return { event: row.event, count: row.count };
  });
  return { total, events };
}

function queryAuditRows(ctx, db, shape, organization, payload) {
  const filters = buildAuditFilters(ctx, shape, organization, payload);
  if (filters.empty) {
    if (payload.beforeKind === 'id') {
      throw new RequestError(409, 'stale-cursor');
    }
    return { items: [], next: null, total: 0, events: [] };
  }
  const { columns } = filters;
  const aggregates = auditAggregates(db, columns, filters.where, filters.parameters);
  const where = [...filters.where];
  const parameters = [...filters.parameters];
  addBeforeFilter(
    db, columns, organization, filters.where, filters.parameters,
    payload, where, parameters,
  );
  let rows;
  try {
    rows = db.prepare(
      `SELECT ${columns.id} AS row_id,
              ${columns.at} AS row_at,
              ${columns.actor} AS row_actor,
              ${columns.target} AS row_target,
              ${columns.event} AS row_event,
              ${columns.summary} AS row_summary,
              ${columns.group ? `${columns.group} AS row_group` : 'NULL AS row_group'}
       FROM console_audit a
       WHERE ${where.join(' AND ')}
       ORDER BY ${columns.at} DESC, ${columns.id} DESC
       LIMIT ?`,
    ).all(...parameters, payload.limit + 1);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!Array.isArray(rows)) throw new RequestError(503, 'unavailable');
  const hasMore = rows.length > payload.limit;
  const selected = hasMore ? rows.slice(0, payload.limit) : rows;
  let { scope } = filters;
  if (scope === null && selected.length > 0) scope = scopedDeviceList(ctx);
  const items = selected.map(row => mapAuditRow(row, scope));
  const next = hasMore && items.length > 0 ? items[items.length - 1].id : null;
  return { items, next, total: aggregates.total, events: aggregates.events };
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
  if (/[",\r\n\t]/.test(text)) {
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
  if (!shape) return { items: [], next: null, total: 0, events: [], asOf: now };
  const { items, next, total, events } = queryAuditRows(
    ctx, db, shape, organization, parsed,
  );
  return { items, next, total, events, asOf: now };
}

function auditExport(ctx, payload) {
  const parsed = parseAuditPayload(payload);
  const now = timestampOf(ctx);
  const organization = organizationId(ctx);
  const db = databaseOf(ctx);
  const shape = auditShape(db);
  if (!shape) {
    return {
      csv: AUDIT_HEADER.join(','),
      asOf: now,
      count: 0,
      total: 0,
      truncated: false,
    };
  }
  const { items, total } = queryAuditRows(ctx, db, shape, organization, parsed);
  const lines = [AUDIT_HEADER.join(',')];
  for (const item of items) {
    lines.push([
      item.id, item.at, item.actor, item.target,
      item.device, item.group, item.event, item.summary,
    ].map(csvCell).join(','));
  }
  const count = items.length;
  return {
    csv: lines.join('\r\n'),
    asOf: now,
    count,
    total,
    truncated: total > count,
  };
}

function countValue(value) {
  return Number.isSafeInteger(value) && value >= 0 ? value : null;
}

function firstCount(...values) {
  for (const value of values) {
    const count = countValue(value);
    if (count !== null) return count;
  }
  return null;
}

function parseSessionStats(raw) {
  if (!isPlainObject(raw)) return { groups: null, participants: null, guests: null };
  if (isPlainObject(raw.sessions)) {
    const nested = raw.sessions;
    return {
      groups: firstCount(
        nested.groups,
        nested.groupSessions,
        nested.activeGroups,
        nested.activeGroupSessions,
        nested.groupCount,
      ),
      participants: firstCount(
        nested.participants,
        nested.groupParticipants,
        nested.activeParticipants,
        nested.participantCount,
      ),
      guests: firstCount(
        nested.guests,
        nested.groupGuests,
        nested.activeGuests,
        nested.guestCount,
      ),
    };
  }
  return {
    groups: firstCount(
      raw.groups,
      raw.groupSessions,
      raw.activeGroups,
      raw.activeGroupSessions,
      raw.groupCount,
      raw.sessions,
    ),
    participants: firstCount(
      raw.participants,
      raw.groupParticipants,
      raw.activeParticipants,
      raw.participantCount,
    ),
    guests: firstCount(
      raw.guests,
      raw.groupGuests,
      raw.activeGuests,
      raw.guestCount,
    ),
  };
}

function telemetryContext(ctx) {
  const configId = ctx?.config?.organization?.id;
  if (typeof configId === 'string' && configId.length > 0) return ctx;
  const sessionId = ctx?.session?.organization?.id;
  if (typeof sessionId !== 'string' || sessionId.length === 0) return ctx;
  const config = isPlainObject(ctx.config) ? ctx.config : {};
  const organization = isPlainObject(ctx.config?.organization) ? ctx.config.organization : {};
  return {
    ...ctx,
    config: {
      ...config,
      organization: { ...organization, id: sessionId },
    },
  };
}

const OVERDUE_REPORT_STATES = new Set(['delayed', 'long-unreported']);

function reportKind(device) {
  if (device.outage === true) return 'unknown';
  if (device.reportSuspended) return 'unknown';
  if (device.reportState === 'normal') return 'normal';
  if (OVERDUE_REPORT_STATES.has(device.reportState)) return 'overdue';
  return 'unknown';
}

function departmentSummary(id, label) {
  return { id, label, normal: 0, total: 0, unknown: 0, overdue: 0 };
}

function analyticsRead(ctx, payload) {
  if (!hasNoKeys(payload)) throw invalid();
  const now = timestampOf(ctx);
  organizationId(ctx);
  databaseOf(ctx, true);
  const scope = scopedDeviceList(ctx);
  const telemetryCtx = telemetryContext(ctx);
  let met = 0;
  let below = 0;
  let unknown = 0;
  let stale = scope.outageSites.size > 0;
  const departments = new Map();
  let unassigned = null;
  const organizationDepartments = new Map();
  let organizationUnassigned = null;
  let hasMappedOrganizationDepartment = false;
  for (const device of scope.list) {
    const kind = reportKind(device);
    const fresh = kind === 'normal';
    if (fresh && device.versionState === 'met') met += 1;
    else if (fresh && device.versionState === 'below') below += 1;
    else unknown += 1;
    if (!fresh) stale = true;
    let department;
    if (device.group) {
      department = departments.get(device.group.id);
      if (!department) {
        department = departmentSummary(device.group.id, device.group.label);
        departments.set(device.group.id, department);
      }
    } else {
      if (unassigned === null) unassigned = departmentSummary('unassigned', 'Unassigned');
      department = unassigned;
    }
    department.total += 1;
    department[kind] += 1;
    let organizationDepartment;
    if (device.department) {
      hasMappedOrganizationDepartment = true;
      organizationDepartment = organizationDepartments.get(device.department.id);
      if (!organizationDepartment) {
        organizationDepartment = departmentSummary(
          device.department.id,
          device.department.label,
        );
        organizationDepartments.set(device.department.id, organizationDepartment);
      }
    } else {
      if (organizationUnassigned === null) {
        organizationUnassigned = departmentSummary(
          UNASSIGNED_DEPARTMENT_ID,
          UNASSIGNED_DEPARTMENT_LABEL,
        );
      }
      organizationDepartment = organizationUnassigned;
    }
    organizationDepartment.total += 1;
    organizationDepartment[kind] += 1;
  }
  const departmentList = [...departments.values()];
  if (unassigned !== null) departmentList.push(unassigned);
  const organizationDepartmentList = [...organizationDepartments.values()];
  if (hasMappedOrganizationDepartment && organizationUnassigned !== null) {
    organizationDepartmentList.push(organizationUnassigned);
  }

  let rttSum = 0;
  let samples = 0;
  if (scope.list.length > MAX_TELEMETRY_DEVICES) stale = true;
  for (const device of scope.list.slice(0, MAX_TELEMETRY_DEVICES)) {
    if (device.outage === true) continue;
    let reading;
    try {
      reading = telemetry(telemetryCtx, 'telemetry.read', { id: device.id });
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

  let sessions = { groups: null, participants: null, guests: null };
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

  const result = {
    asOf: now,
    version: { met, total: met + below, unknown },
    relay: { meanMs: samples === 0 ? null : rttSum / samples, samples },
    sessions,
    departments: departmentList,
    stale,
  };
  if (hasMappedOrganizationDepartment) {
    result.organizationDepartments = organizationDepartmentList;
  }
  return result;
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
