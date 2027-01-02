// Console shell domain: per-organization/actor settings, notice
// acknowledgements and notification views derived from console_audit.
// Runs inside the caller's transaction; this module never begins one.
// Personal rows are keyed by the gateway-provided actorKey (sha256 digest of
// the member's identity), never by the reusable member id.

import { RequestError } from '../server/http.mjs';
import * as approvalDomain from './approval.mjs';
import { reconcileConnectionSessions } from './connections.mjs';

const SETTINGS_TABLE = 'console_shell_settings';
const ACK_TABLE = 'console_shell_notice_ack';
const NOTICE_LIMIT = 100;

const DEFAULT_SETTINGS = Object.freeze({
  theme: 'system',
  language: 'system',
  preset: 'classic',
  surface: 'solid',
  font: 'system',
  density: 'normal',
  radius: 'normal',
  motion: 'system',
  idleMinutes: 0,
});

const SETTING_VALUES = Object.freeze({
  theme: Object.freeze(['light', 'dark', 'system']),
  language: Object.freeze(['ko', 'en', 'system']),
  preset: Object.freeze(['classic', 'royal-blue', 'ink', 'forest', 'royal', 'mono', 'amber']),
  surface: Object.freeze(['solid', 'glass']),
  font: Object.freeze(['system', 'sans', 'mono']),
  density: Object.freeze(['compact', 'normal', 'comfortable']),
  radius: Object.freeze(['square', 'normal', 'round']),
  motion: Object.freeze(['system', 'reduced', 'full']),
  idleMinutes: Object.freeze([0, 5, 15, 30, 60]),
});
const SETTING_KEYS = Object.keys(DEFAULT_SETTINGS);

const DESTINATION_ENV = Object.freeze([
  ['app', 'RETE_CONSOLE_APP_URL'],
  ['web', 'RETE_CONSOLE_WEB_URL'],
  ['support', 'RETE_CONSOLE_SUPPORT_URL'],
  ['customer', 'RETE_CONSOLE_CUSTOMER_URL'],
]);

const SHELL_SCHEMA = `
CREATE TABLE IF NOT EXISTS ${SETTINGS_TABLE} (
  organization_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  settings TEXT NOT NULL,
  revision INTEGER NOT NULL,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, actor_key)
);
CREATE TABLE IF NOT EXISTS ${ACK_TABLE} (
  organization_id TEXT NOT NULL,
  actor_key TEXT NOT NULL,
  notification_id TEXT NOT NULL,
  acknowledged_at INTEGER NOT NULL,
  PRIMARY KEY (organization_id, actor_key, notification_id)
);
`;

// Actual console_audit is (id, org, actor, at, event, target, summary); the
// aliases keep older/local fixtures readable without weakening scope.
const AUDIT_ALIASES = Object.freeze({
  id: Object.freeze(['id']),
  org: Object.freeze(['org', 'organization_id', 'org_id']),
  actor: Object.freeze(['actor', 'actor_id', 'member_id', 'member']),
  at: Object.freeze(['at', 'created_at']),
  event: Object.freeze(['event', 'action']),
});

function invalid() {
  return new RequestError(400, 'invalid-payload');
}

function isPlainObject(value) {
  if (value === null || typeof value !== 'object' || Array.isArray(value)) return false;
  const prototype = Object.getPrototypeOf(value);
  return prototype === Object.prototype || prototype === null;
}

function exactKeys(value, keys) {
  if (!isPlainObject(value)) return false;
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  for (const key of keys) {
    if (!Object.hasOwn(value, key)) return false;
  }
  return true;
}

function validSettingValue(key, value) {
  if (key === 'idleMinutes') {
    return Number.isInteger(value) && SETTING_VALUES.idleMinutes.includes(value);
  }
  return typeof value === 'string' && SETTING_VALUES[key].includes(value);
}

function validSettingsPatch(value) {
  if (!isPlainObject(value)) return false;
  const keys = Object.keys(value);
  if (keys.length === 0) return false;
  for (const key of keys) {
    if (!Object.hasOwn(DEFAULT_SETTINGS, key)) return false;
    if (!validSettingValue(key, value[key])) return false;
  }
  return true;
}

function validRevision(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function validNotificationId(value) {
  return typeof value === 'string' && /^[A-Za-z0-9._:-]{1,128}$/.test(value);
}

function timestamp(ctx) {
  return Number.isSafeInteger(ctx.now) && ctx.now >= 0 ? ctx.now : Date.now();
}

function ensureSchema(db) {
  db.exec(SHELL_SCHEMA);
}

function matchConfiguredMember(entries, member) {
  let best = null;
  let bestScore = -1;
  for (const entry of entries) {
    if (!entry || entry.id !== member.id) continue;
    if (entry.issuer !== undefined && member.issuer !== undefined &&
        entry.issuer !== member.issuer) {
      continue;
    }
    if (entry.subject !== undefined && member.subject !== undefined &&
        entry.subject !== member.subject) {
      continue;
    }
    const score = (entry.issuer !== undefined ? 1 : 0) + (entry.subject !== undefined ? 1 : 0);
    if (score > bestScore) {
      best = entry;
      bestScore = score;
    }
  }
  return best;
}

function actorOf(ctx) {
  const member = ctx?.member;
  if (!member || typeof member !== 'object' || typeof member.id !== 'string' ||
      member.id.length === 0 || member.id.length > 256) {
    throw new RequestError(401, 'unauthenticated');
  }
  const actorKey = ctx?.actorKey;
  if (typeof actorKey !== 'string' || actorKey.length === 0 || actorKey.length > 256) {
    throw new RequestError(401, 'unauthenticated');
  }
  const config = ctx.config;
  const organization = config?.organization;
  if (!organization || typeof organization !== 'object' || typeof organization.id !== 'string' ||
      organization.id.length === 0 || organization.id.length > 256) {
    throw new RequestError(503, 'unavailable');
  }
  let configured = null;
  if (Array.isArray(config.members)) {
    configured = matchConfiguredMember(config.members, member);
    if (!configured) throw new RequestError(403, 'no-membership');
    if (configured.role !== 'admin' && configured.role !== 'viewer') {
      throw new RequestError(403, 'no-membership');
    }
  }
  const admin = configured
    ? configured.role === 'admin' && ctx.admin !== false
    : ctx.admin === true;
  return {
    actorKey,
    organizationId: organization.id,
    organizationLabel: typeof organization.label === 'string' ? organization.label : '',
    admin,
  };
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
  return value;
}

function destinations() {
  const result = {};
  for (const [key, environment] of DESTINATION_ENV) {
    const value = safeDestination(process.env[environment]);
    if (value !== null) result[key] = value;
  }
  return result;
}

function quoteIdent(name) {
  return `"${String(name).replaceAll('"', '""')}"`;
}

function auditShape(db) {
  const columns = db.prepare('PRAGMA table_info(console_audit)').all();
  if (columns.length === 0) return null;
  const byLower = new Map(columns.map(column => [column.name.toLowerCase(), column.name]));
  const shape = {};
  for (const [key, candidates] of Object.entries(AUDIT_ALIASES)) {
    const found = candidates.find(candidate => byLower.has(candidate));
    if (found === undefined) return null;
    shape[key] = byLower.get(found);
  }
  return shape;
}

function noticeTitle(event) {
  const name = typeof event === 'string' ? event : '';
  if (name === 'shell.settings.save' || name === 'shell.settings.update') return 'Settings updated';
  if (name === 'shell.settings.reset') return 'Settings reset';
  const separator = name.indexOf('.');
  const domain = separator === -1 ? name : name.slice(0, separator);
  switch (domain) {
    case 'shell': return 'Console settings updated';
    case 'settings': return 'Settings updated';
    case 'telemetry': return 'Telemetry updated';
    case 'jobs':
    case 'job': return 'Job updated';
    case 'support': return 'Support updated';
    case 'devices':
    case 'device': return 'Device updated';
    case 'members':
    case 'member': return 'Member updated';
    case 'policy': return 'Policy updated';
    case 'audit': return 'Audit updated';
    case 'auth': return 'Session updated';
    default: return 'Console activity';
  }
}

function noticeTime(value) {
  const numeric = typeof value === 'number' ? value : Number(value);
  if (Number.isFinite(numeric)) return Math.trunc(numeric);
  if (typeof value === 'string') {
    const parsed = Date.parse(value);
    if (Number.isFinite(parsed)) return parsed;
  }
  return 0;
}

function loadSettings(db, actor) {
  const row = db.prepare(
    `SELECT settings, revision FROM ${SETTINGS_TABLE}
     WHERE organization_id = ? AND actor_key = ?`,
  ).get(actor.organizationId, actor.actorKey);
  if (!row) {
    return { settings: { ...DEFAULT_SETTINGS }, revision: 1 };
  }
  let stored;
  try {
    stored = JSON.parse(row.settings);
  } catch {
    throw new RequestError(503, 'unavailable');
  }
  if (!isPlainObject(stored)) throw new RequestError(503, 'unavailable');
  const settings = { ...DEFAULT_SETTINGS };
  for (const key of SETTING_KEYS) {
    if (Object.hasOwn(stored, key) && validSettingValue(key, stored[key])) {
      settings[key] = stored[key];
    }
  }
  const revision = Number.isSafeInteger(row.revision) && row.revision >= 0 ? row.revision : 1;
  return { settings, revision };
}

function readNotifications(db, actor) {
  const shape = auditShape(db);
  if (!shape) return { notifications: [], unread: 0 };
  const idColumn = `a.${quoteIdent(shape.id)}`;
  const idText = `CAST(${idColumn} AS TEXT)`;
  const orgColumn = `a.${quoteIdent(shape.org)}`;
  const actorColumn = `a.${quoteIdent(shape.actor)}`;
  const atColumn = `a.${quoteIdent(shape.at)}`;
  const eventColumn = `a.${quoteIdent(shape.event)}`;
  const scope = actor.admin
    ? `${orgColumn} = ?`
    : `${orgColumn} = ? AND ${actorColumn} = ?`;
  const scopeParams = actor.admin
    ? [actor.organizationId]
    : [actor.organizationId, actor.actorKey];
  const unreadRow = db.prepare(
    `SELECT COUNT(*) AS count
     FROM console_audit a
     WHERE ${scope}
       AND NOT EXISTS (
         SELECT 1 FROM ${ACK_TABLE} k
         WHERE k.organization_id = ? AND k.actor_key = ? AND k.notification_id = ${idText}
       )`,
  ).get(...scopeParams, actor.organizationId, actor.actorKey);
  const unread = Number(unreadRow?.count ?? 0);
  const rows = db.prepare(
    `SELECT ${idText} AS notice_id,
            ${eventColumn} AS notice_event,
            ${atColumn} AS notice_time,
            CASE WHEN k.notification_id IS NULL THEN 0 ELSE 1 END AS notice_read
     FROM console_audit a
     LEFT JOIN ${ACK_TABLE} k
       ON k.organization_id = ? AND k.actor_key = ? AND k.notification_id = ${idText}
     WHERE ${scope}
     ORDER BY notice_read ASC, ${atColumn} DESC, ${idColumn} DESC
     LIMIT ${NOTICE_LIMIT}`,
  ).all(actor.organizationId, actor.actorKey, ...scopeParams);
  const notifications = [];
  for (const row of rows) {
    if (row.notice_id === null || row.notice_id === undefined) continue;
    notifications.push({
      id: String(row.notice_id),
      title: noticeTitle(row.notice_event),
      at: noticeTime(row.notice_time),
      read: Number(row.notice_read) === 1,
    });
  }
  return { notifications, unread };
}

const APPROVAL_TABLE = 'console_connection_request';
const APPROVAL_BADGE_SAVEPOINT = 'rete_console_shell_approval_badge';
const APPROVAL_BADGE_MAX_PAGES = 100;
const APPROVAL_BADGE_PAGE_LIMIT = 100;
const APPROVAL_CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,64}$/;

// Production approval queries are only meaningful once their real connection
// request table exists. Other console domains create similarly named tables
// (for example console_device_policy_*), so match the exact table name. A
// missing table makes the domain's empty list ambiguous with a real zero, so
// the badge is omitted instead of reporting a misleading count.
function approvalTableExists(db) {
  if (!db || typeof db.prepare !== 'function') return false;
  try {
    const row = db.prepare(
      `SELECT 1 AS found FROM sqlite_master
       WHERE type = 'table' AND name = ?`,
    ).get(APPROVAL_TABLE);
    return row !== undefined;
  } catch {
    return false;
  }
}

function rollbackApprovalSavepoint(db) {
  db.exec(`ROLLBACK TO "${APPROVAL_BADGE_SAVEPOINT}"`);
  db.exec(`RELEASE "${APPROVAL_BADGE_SAVEPOINT}"`);
}

function approvalRequestId(item) {
  if (!isPlainObject(item)) return null;
  const id = item.requestId;
  if (typeof id !== 'string' || id.trim().length === 0) return null;
  return id;
}

// Upper bound for the number of pending candidate rows the production
// projection can ever return for one organization. It only bounds pagination;
// the badge count itself always comes from the verified pages. The statement is
// fixed SQL (bind parameter only) and stays on pending rows so it never reads
// active or terminal decision history.
function pendingCandidateLimit(db, organizationId) {
  try {
    const row = db.prepare(
      `SELECT COUNT(*) AS count
       FROM console_connection_request
       WHERE organization_id = ?
         AND state = 'pending'
         AND approval_state = 'pending'`,
    ).get(organizationId);
    const count = row?.count;
    return Number.isSafeInteger(count) && count >= 0 ? count : null;
  } catch {
    return null;
  }
}

// The approval queue badge is optional state: only verified admins with an
// eligible membership receive it, and only when the approval domain can give a
// real actor-scoped answer. Missing tables or duty data omit the key rather
// than reporting a misleading zero. Production reads use the pending-only
// projection and never load active or terminal decision history to count
// pending tasks. They run inside a rollback-only savepoint: lazy expiry may
// write audit rows, and a shell read must not commit those changes (or leave
// an unaudited expiry behind when the audit write fails). Session liveness
// reconciliation runs inside that savepoint before the pending projection,
// matching the gateway's real approval.list pre-action. Rollback or release
// failures propagate so the enclosing gateway transaction aborts instead of
// committing unaudited state. Injected test approval handlers keep their
// direct approval(ctx, 'approval.list', payload) behavior.
function readApprovalBadge(ctx, actor) {
  if (ctx?.admin !== true || !actor.admin) return null;
  const injected = typeof ctx?.approval === 'function' ? ctx.approval : null;
  const production = injected === null;
  if (production && typeof approvalDomain.pendingDecisionPage !== 'function') {
    return null;
  }
  const db = ctx?.db;
  let savepoint = false;
  if (production) {
    if (!approvalTableExists(db)) return null;
    try {
      db.exec(`SAVEPOINT "${APPROVAL_BADGE_SAVEPOINT}"`);
      savepoint = true;
    } catch {
      return null;
    }
  }
  let count = 0;
  let cursor = null;
  let pages = 0;
  let observed = 0;
  let pendingLimit = null;
  const cursors = new Set();
  const requestIds = new Set();
  try {
    if (production) {
      pendingLimit = pendingCandidateLimit(db, actor.organizationId);
      if (pendingLimit === null) return null;
    }
    if (production && typeof ctx.isConsoleSessionActive === 'function') {
      reconcileConnectionSessions({
        db,
        config: ctx.config,
        now: ctx.now,
        audit: ctx.audit,
        isActive: ctx.isConsoleSessionActive,
      });
    }
    while (true) {
      const payload = cursor === null ? {} : { after: cursor };
      const result = production
        ? approvalDomain.pendingDecisionPage(ctx, payload)
        : injected(ctx, 'approval.list', payload);
      pages += 1;
      if (!result || typeof result !== 'object' || !Array.isArray(result.items)) {
        return null;
      }
      const items = result.items;
      if (items.length > APPROVAL_BADGE_PAGE_LIMIT) return null;
      if (production) {
        observed += items.length;
        if (observed > pendingLimit) return null;
      }
      const hasNext = Object.hasOwn(result, 'nextAfter');
      const paginated = hasNext || cursor !== null;
      let next = null;
      if (paginated) {
        if (items.length === 0) return null;
        for (const item of items) {
          const id = approvalRequestId(item);
          if (id === null || requestIds.has(id)) return null;
          requestIds.add(id);
        }
        if (hasNext) {
          next = result.nextAfter;
          if (typeof next !== 'string' || !APPROVAL_CURSOR_PATTERN.test(next)) {
            return null;
          }
          if (items[items.length - 1].requestId !== next) return null;
          if (cursors.has(next) || (cursor !== null && next === cursor)) return null;
        }
      }
      for (const item of items) {
        if (item && typeof item === 'object' && item.canDecide === true) count += 1;
      }
      if (!hasNext) break;
      if (production) {
        // A continued page must contribute at least one new request id, so
        // reaching the pending-row bound before another page is ambiguous.
        if (observed >= pendingLimit) return null;
      } else if (pages >= APPROVAL_BADGE_MAX_PAGES) {
        return null;
      }
      cursors.add(next);
      cursor = next;
    }
  } catch {
    return null;
  } finally {
    if (savepoint) rollbackApprovalSavepoint(db);
  }
  return count;
}

function buildState(ctx, actor) {
  const db = ctx.db;
  if (!db || typeof db.prepare !== 'function') throw new RequestError(503, 'unavailable');
  ensureSchema(db);
  const { settings, revision } = loadSettings(db, actor);
  const { notifications, unread } = readNotifications(db, actor);
  const badges = { notifications: unread };
  const approvalCount = readApprovalBadge(ctx, actor);
  if (approvalCount !== null) badges.approval = approvalCount;
  return {
    organization: { id: actor.organizationId, label: actor.organizationLabel },
    destinations: destinations(),
    notifications,
    unread,
    badges,
    settings,
    revision,
  };
}

function visibleAudit(db, actor, id) {
  const shape = auditShape(db);
  if (!shape) return false;
  const predicate = `CAST(${quoteIdent(shape.id)} AS TEXT) = ? AND ` +
    `${quoteIdent(shape.org)} = ?` +
    (actor.admin ? '' : ` AND ${quoteIdent(shape.actor)} = ?`);
  const parameters = actor.admin
    ? [id, actor.organizationId]
    : [id, actor.organizationId, actor.actorKey];
  const row = db.prepare(
    `SELECT 1 AS found FROM console_audit WHERE ${predicate} LIMIT 1`,
  ).get(...parameters);
  return row !== undefined;
}

function readAction(ctx, payload) {
  const actor = actorOf(ctx);
  if (!exactKeys(payload, [])) throw invalid();
  return buildState(ctx, actor);
}

function ackAction(ctx, payload) {
  const actor = actorOf(ctx);
  if (!exactKeys(payload, ['id']) || !validNotificationId(payload.id)) throw invalid();
  const db = ctx.db;
  if (!db || typeof db.prepare !== 'function') throw new RequestError(503, 'unavailable');
  ensureSchema(db);
  if (!visibleAudit(db, actor, payload.id)) throw new RequestError(404, 'not-found');
  db.prepare(
    `INSERT OR IGNORE INTO ${ACK_TABLE}
     (organization_id, actor_key, notification_id, acknowledged_at)
     VALUES (?, ?, ?, ?)`,
  ).run(actor.organizationId, actor.actorKey, payload.id, timestamp(ctx));
  return buildState(ctx, actor);
}

function isDefaultSettings(settings) {
  return SETTING_KEYS.every(key => settings[key] === DEFAULT_SETTINGS[key]);
}

function saveAction(ctx, payload) {
  const actor = actorOf(ctx);
  if (!exactKeys(payload, ['revision', 'settings']) ||
      !validRevision(payload.revision) ||
      !validSettingsPatch(payload.settings)) {
    throw invalid();
  }
  const db = ctx.db;
  if (!db || typeof db.prepare !== 'function') throw new RequestError(503, 'unavailable');
  ensureSchema(db);
  const current = loadSettings(db, actor);
  if (payload.revision !== current.revision) throw new RequestError(409, 'stale-revision');

  const merged = { ...current.settings };
  for (const key of SETTING_KEYS) {
    if (Object.hasOwn(payload.settings, key)) merged[key] = payload.settings[key];
  }
  const ordered = {};
  for (const key of SETTING_KEYS) ordered[key] = merged[key];
  const revision = current.revision + 1;
  const reset = isDefaultSettings(ordered) &&
    (!isDefaultSettings(current.settings) || Object.keys(payload.settings).length === SETTING_KEYS.length);

  db.prepare(
    `INSERT INTO ${SETTINGS_TABLE}
     (organization_id, actor_key, settings, revision, updated_at)
     VALUES (?, ?, ?, ?, ?)
     ON CONFLICT (organization_id, actor_key) DO UPDATE SET
       settings = excluded.settings,
       revision = excluded.revision,
       updated_at = excluded.updated_at`,
  ).run(actor.organizationId, actor.actorKey, JSON.stringify(ordered), revision, timestamp(ctx));

  if (typeof ctx.audit !== 'function') throw new RequestError(503, 'unavailable');
  if (reset) {
    ctx.audit('shell.settings.reset', 'console-settings', 'Console settings reset');
  } else {
    ctx.audit('shell.settings.save', 'console-settings', 'Console settings updated');
  }
  return buildState(ctx, actor);
}

export function shell(ctx, action, payload) {
  switch (action) {
    case 'shell.read': return readAction(ctx, payload);
    case 'shell.ack': return ackAction(ctx, payload);
    case 'shell.save': return saveAction(ctx, payload);
    default: throw new RequestError(404, 'not-found');
  }
}
