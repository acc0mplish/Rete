import { createHash } from 'node:crypto';
import { existsSync, mkdirSync } from 'node:fs';
import { dirname } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { BODY_LIMIT, hasJsonType, json, readJson, rejectRequest, RequestError } from '../server/http.mjs';
import { hasServiceBearer } from '../server/service-readers.mjs';
import { authorizedMember } from '../server/trust-rollout-route.mjs';
import {
  ACCESS_AUDIT_BATCH_SIZE,
  ACCESS_AUDIT_FETCH_LIMIT,
  ACCESS_PROJECTION_INSERT,
  ACCESS_PROJECTION_SCHEMA,
  ACCESS_PROJECTION_SELECT,
  normalizePendingAccessAudits,
} from './access-projection.mjs';
import { reconcileConnectionSessions } from './connections.mjs';
import { ensureDevicePolicySchema } from './device-policy.mjs';
import { dispatch as defaultDispatch } from './dispatch.mjs';
import { enqueueWebhook } from './webhooks.mjs';

export const CONSOLE_PATH = '/api/management/console';
export const CONSOLE_TELEMETRY_PATH = '/api/management/console/telemetry';

const SESSION_REVISION = /^[0-9a-f]{32}$/;
const ACTION = /^[a-z][a-z0-9-]{0,31}\.[a-z][a-z0-9-]{0,47}$/;
const CONTROL = /[\u0000-\u001f\u007f]/;
const AUDIT_SCHEMA = `
  CREATE TABLE IF NOT EXISTS console_audit (
    id INTEGER PRIMARY KEY NOT NULL,
    org TEXT NOT NULL,
    actor TEXT NOT NULL,
    at INTEGER NOT NULL,
    event TEXT NOT NULL,
    target TEXT NOT NULL,
    summary TEXT NOT NULL,
    group_id TEXT
  );
`;
const AUDIT_INSERT = `
  INSERT INTO console_audit (org, actor, at, event, target, summary)
  VALUES (?, ?, ?, ?, ?, ?)
`;
const AUDIT_GROUP_INSERT = `
  INSERT INTO console_audit (org, actor, at, event, target, summary, group_id)
  VALUES (?, ?, ?, ?, ?, ?, ?)
`;
const TRUSTED_FINGERPRINT = /^[0-9a-f]{64}$/;
const AUTHORITY_SENSITIVE = /^(?:approval|connection)\./;
const TERMINAL_ACTIONS = new Set([
  'connection.open',
  'connection.status',
  'connection.release',
  'connection.cancel',
  'approval.decide',
  'approval.revoke',
]);
const TERMINAL_STATES = new Set(['expired', 'revoked']);
const TERMINAL_STATUSES = new Set([403, 404, 409]);
const SESSION_RECONCILE_ACTIONS = new Set([
  'approval.list',
  'approval.decide',
  'approval.revoke',
  'connection.open',
]);
const APPROVAL_RECONCILE_PROOF_ACTIONS = new Set([
  'approval.decide',
  'approval.revoke',
]);
// Deterministic system actor derived only from this local constant, never host or session data.
const SESSION_RECONCILE_ACTOR = createHash('sha256')
  .update('console-system:session-reconcile:v1')
  .digest('hex');
const WEBHOOK_SYSTEM_ACTOR = createHash('sha256')
  .update('console-system:webhook-delivery:v1')
  .digest('hex');
const OUTBOX_SAVEPOINT = 'rete_webhook_outbox';
const AUDIT_DRAIN_BATCHES = 32;
const ENQUEUE_FAILURE_EVENT = 'webhook.enqueue.failed';
const ENQUEUE_FAILURE_TARGET = 'console-webhook';
const ENQUEUE_FAILURE_CODE = /^[a-z][a-z0-9-]{0,63}$/;

export function actorKey(member) {
  return createHash('sha256')
    .update(JSON.stringify([member.id, member.issuer, member.subject]))
    .digest('hex');
}

function safeAuditText(value, limit) {
  return typeof value === 'string' && value.length <= limit && !CONTROL.test(value);
}

function validateAuditText(event, target, summary) {
  if (!safeAuditText(event, 128) || !safeAuditText(target, 256) || !safeAuditText(summary, 512)) {
    throw new RequestError(400, 'invalid-audit');
  }
}

function validateAuditGroupId(groupId) {
  if (groupId === null) return;
  if (typeof groupId !== 'string' || groupId.length === 0 || !safeAuditText(groupId, 256)) {
    throw new RequestError(400, 'invalid-audit');
  }
}

function auditHasColumn(database, name) {
  const columns = database.prepare('PRAGMA table_info(console_audit)').all();
  return Array.isArray(columns) && columns.some(column =>
    typeof column?.name === 'string' && column.name.toLowerCase() === name);
}

function ensureAuditGroupIdColumn(database) {
  if (auditHasColumn(database, 'group_id')) return;
  try {
    database.exec('ALTER TABLE console_audit ADD COLUMN group_id TEXT');
  } catch (error) {
    let migrated = false;
    try {
      migrated = auditHasColumn(database, 'group_id');
    } catch {
      migrated = false;
    }
    if (!migrated) throw error;
  }
}

function migrateLegacyAuditGroups(database) {
  if (!auditHasColumn(database, 'groupid')) return;
  const rows = database.prepare(`
    SELECT "id" AS audit_id, "groupId" AS legacy_group_id
    FROM "console_audit"
    WHERE "event" IN ('policy.publish', 'policy.rollback')
      AND "group_id" IS NULL
      AND typeof("groupId") = 'text'
      AND length("groupId") > 0
      AND length("groupId") <= 256
  `).all();
  if (!Array.isArray(rows) || rows.length === 0) return;
  const update = database.prepare(`
    UPDATE "console_audit"
    SET "group_id" = ?
    WHERE "id" = ?
      AND "group_id" IS NULL
      AND "event" IN ('policy.publish', 'policy.rollback')
      AND "groupId" = ?
  `);
  for (const row of rows) {
    const groupId = row?.legacy_group_id;
    if (typeof groupId !== 'string' || groupId.length === 0 ||
        !safeAuditText(groupId, 256)) {
      continue;
    }
    const result = update.run(groupId, row.audit_id, groupId);
    if (result?.changes !== 1) throw new Error('Console audit group migration failed');
  }
}

function ensureAuditSchema(database) {
  database.exec(AUDIT_SCHEMA);
  database.exec('BEGIN IMMEDIATE');
  try {
    ensureAuditGroupIdColumn(database);
    migrateLegacyAuditGroups(database);
    database.exec('COMMIT');
  } catch (error) {
    try {
      database.exec('ROLLBACK');
    } catch {
      // Preserve the schema initialization error.
    }
    throw error;
  }
}

function auditRowId(result) {
  const value = result?.lastInsertRowid;
  if (typeof value === 'number' && Number.isSafeInteger(value) && value >= 0) return value;
  if (typeof value === 'bigint' && value >= 0n && value <= 9007199254740991n) {
    return Number(value);
  }
  throw new Error('Console audit write failed');
}

function writeAuditRow(database, { organizationId, actor, at, event, target, summary }) {
  validateAuditText(event, target, summary);
  if (!Number.isSafeInteger(at) || at < 0 ||
      typeof organizationId !== 'string' || organizationId.length === 0 ||
      !safeAuditText(organizationId, 256) ||
      typeof actor !== 'string' || actor.length === 0 || actor.length > 256) {
    throw new RequestError(400, 'invalid-audit');
  }
  if (!database || typeof database.prepare !== 'function') {
    throw new RequestError(503, 'unavailable');
  }
  const result = database.prepare(AUDIT_INSERT).run(
    organizationId, actor, at, event, target, summary,
  );
  if (result?.changes !== 1) throw new Error('Console audit write failed');
  return auditRowId(result);
}

function terminalMarker(error) {
  if (!(error instanceof RequestError)) return null;
  if (!TERMINAL_STATUSES.has(error.status)) return null;
  const descriptor = Object.getOwnPropertyDescriptor(error, 'terminalAction');
  if (!descriptor || !Object.hasOwn(descriptor, 'value') ||
      descriptor.writable !== false || descriptor.configurable !== false ||
      !TERMINAL_STATES.has(descriptor.value)) {
    return null;
  }
  return descriptor.value;
}

function commitsTerminal(action, error, trustedConsent = false) {
  if (trustedConsent) return terminalMarker(error) !== null;
  if (TERMINAL_ACTIONS.has(action)) return terminalMarker(error) !== null;
  if (action === 'approval.list' && error instanceof RequestError &&
      error.status === 409 && error.code === 'stale-approval-cursor') {
    return terminalMarker(error) !== null;
  }
  return false;
}

function deniedErrorCode(action, error) {
  if (!(error instanceof RequestError)) return null;
  if (error.status === 403 && error.code === 'forbidden') return 'forbidden';
  if (error.status === 409 && error.code === 'stale-assignment') return 'stale-assignment';
  if (action === 'modules.change' && error.status === 409 &&
      typeof error.code === 'string' && MODULE_CHANGE_DENIALS.has(error.code)) {
    return MODULE_CHANGE_DENIALS.get(error.code);
  }
  if (action === 'webhook.test') {
    if (error.status === 404 && error.code === 'not-found') return 'not-found';
    if (error.status === 409 && error.code === 'not-subscribed') return 'not-subscribed';
  }
  return null;
}

const MODULE_CHANGE_DENIALS = Object.freeze(new Map([
  ['module-locked', 'module-locked'],
  ['module-enforced', 'module-enforced'],
  ['module-required', 'module-required'],
  ['dependency-required', 'dependency-required'],
  ['dependency-disabled', 'dependency-disabled'],
  ['dependency-unsupported', 'dependency-unsupported'],
  ['module-disabled', 'module-disabled'],
  ['personal-not-allowed', 'personal-not-allowed'],
  ['conflict', 'conflict'],
]));

const UNVERIFIED_STEP_UP = Object.freeze({ verified: false, expiresAt: null });

function normalizeStepUp(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    return UNVERIFIED_STEP_UP;
  }
  const verified = value.verified;
  if (typeof verified !== 'boolean') return UNVERIFIED_STEP_UP;
  const expiresAt = value.expiresAt;
  if (expiresAt !== null && !(Number.isSafeInteger(expiresAt) && expiresAt >= 0)) {
    return UNVERIFIED_STEP_UP;
  }
  return Object.freeze({ verified, expiresAt });
}

function captureStepUp(auth, req) {
  if (typeof auth?.consoleStepUp !== 'function') return UNVERIFIED_STEP_UP;
  try {
    return normalizeStepUp(auth.consoleStepUp(req));
  } catch {
    return UNVERIFIED_STEP_UP;
  }
}

function currentTime() {
  const at = Date.now();
  if (!Number.isSafeInteger(at) || at < 0) throw new RequestError(503, 'unavailable');
  return at;
}

function memberIdentity(member) {
  return [member.id, member.issuer, member.subject, member.role ?? ''];
}

function captureAccess(auth, registry, req) {
  const member = authorizedMember(auth, registry, req);
  const session = registry.me(member);
  const revision = typeof auth?.sessionRevision === 'function' ? auth.sessionRevision(req) : null;
  if (typeof revision !== 'string' || !SESSION_REVISION.test(revision)) {
    throw new RequestError(401, 'unauthenticated');
  }
  const requested = req.headersDistinct['x-rete-session-revision'];
  if (requested?.length !== 1 || typeof requested[0] !== 'string' || !SESSION_REVISION.test(requested[0])) {
    throw new RequestError(400, 'invalid-query');
  }
  if (requested[0] !== revision) throw new RequestError(409, 'stale-session');
  if (!member || typeof member.id !== 'string' ||
      typeof member.issuer !== 'string' || typeof member.subject !== 'string' ||
      !session || typeof session !== 'object' ||
      typeof session.organization?.id !== 'string' || session.organization.id.length === 0 ||
      typeof session.principal?.id !== 'string' || session.principal.id.length === 0 ||
      typeof session.scopeRevision !== 'string' || session.scopeRevision.length === 0) {
    throw new RequestError(503, 'unavailable');
  }
  if (session.principal.id !== member.id) {
    throw new RequestError(403, 'forbidden');
  }
  const scopes = req.headersDistinct['x-rete-scope-revision'];
  if (scopes?.length !== 1 || scopes[0] !== session.scopeRevision) {
    throw new RequestError(403, 'forbidden');
  }
  return {
    member,
    session,
    revision,
    identity: memberIdentity(member),
    organizationId: session.organization.id,
    actor: session.principal.id,
    scopeRevision: session.scopeRevision,
    admin: session.principal.role === 'admin' && session.permissions?.organization === true,
  };
}

function requireSameAccess(before, after) {
  if (before.identity[0] !== after.identity[0] ||
      before.identity[1] !== after.identity[1] ||
      before.identity[2] !== after.identity[2] ||
      before.organizationId !== after.organizationId ||
      before.actor !== after.actor) {
    throw new RequestError(403, 'forbidden');
  }
  if (before.revision !== after.revision ||
      before.scopeRevision !== after.scopeRevision ||
      before.admin !== after.admin ||
      before.identity[3] !== after.identity[3]) {
    throw new RequestError(409, 'stale-session');
  }
}

function parseConsoleBody(body) {
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, 'invalid-console-request');
  }
  const keys = Object.keys(body);
  if (keys.length !== 2 || !Object.hasOwn(body, 'action') || !Object.hasOwn(body, 'payload')) {
    throw new RequestError(400, 'invalid-console-request');
  }
  if (typeof body.action !== 'string' || !ACTION.test(body.action)) {
    throw new RequestError(400, 'invalid-console-request');
  }
  const { payload } = body;
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RequestError(400, 'invalid-console-request');
  }
  return { action: body.action, payload };
}

export function openConsoleGateway({ auth, registry, config, dispatch } = {}) {
  if (!auth || !registry || !config || typeof config !== 'object' ||
      typeof config.db !== 'string' || config.db.length === 0) {
    throw new Error('Invalid console gateway configuration');
  }
  const dispatchConsole = dispatch === undefined ? defaultDispatch : dispatch;
  if (typeof dispatchConsole !== 'function') throw new Error('Invalid console dispatch');
  const accessProjectionAvailable = typeof registry.pendingAccessAudits === 'function' &&
    typeof registry.acknowledgeAccessAudits === 'function';
  const realDefaultDispatch = dispatchConsole === defaultDispatch;

  let db = null;
  let auditInsert = null;
  let auditGroupInsert = null;
  let closed = false;
  let pendingInvalidation = false;
  let reconciliationQueued = false;
  let reconciling = false;
  let unsubscribeSessionInvalidation = null;
  const sessionLifetime = typeof auth.isConsoleSessionActive === 'function' &&
    typeof auth.bindConsoleSessionInvalidation === 'function';

  // Authoritative session validation for reconciliation; may expire or revoke sessions.
  function consoleSessionActive(hash) {
    if (typeof hash !== 'string' || hash.length === 0) return false;
    try {
      return auth.isConsoleSessionActive(hash) === true;
    } catch {
      // Fail closed when the session store cannot confirm liveness.
      return false;
    }
  }

  // Strict authoritative validation for approval reconciliation: preserve the
  // provider's raw result and exceptions so the reconciler can distinguish an
  // explicit false from an unavailable liveness source.
  function strictConsoleSessionActive(hash) {
    if (typeof hash !== 'string' || hash.length === 0) return false;
    return auth.isConsoleSessionActive(hash);
  }

  // Pure badge inspection: never falls back to the mutating authoritative check.
  function consoleSessionPeek(hash) {
    if (typeof hash !== 'string' || hash.length === 0) return false;
    try {
      return typeof auth.peekConsoleSessionActive === 'function' &&
        auth.peekConsoleSessionActive(hash) === true;
    } catch {
      // Fail closed when pure liveness inspection is unavailable.
      return false;
    }
  }

  // Strict pure inspection for approval workflows: never mutates, and any
  // unavailable or indeterminate result fails closed as unavailable.
  function strictConsoleSessionPeek(hash) {
    if (typeof hash !== 'string' || hash.length === 0) return false;
    if (typeof auth.peekConsoleSessionActive !== 'function') {
      throw new RequestError(503, 'unavailable');
    }
    let active;
    try {
      active = auth.peekConsoleSessionActive(hash);
    } catch {
      throw new RequestError(503, 'unavailable');
    }
    if (typeof active !== 'boolean') throw new RequestError(503, 'unavailable');
    return active;
  }

  function consoleFilename() {
    return config.db === ':memory:' ? ':memory:' : `${config.db}.console.sqlite`;
  }

  function ensureDb() {
    if (closed) throw new RequestError(503, 'unavailable');
    if (db !== null) return db;
    const filename = consoleFilename();
    if (filename !== ':memory:') {
      try {
        mkdirSync(dirname(filename), { recursive: true });
      } catch {
        // Let SQLite report the real open failure below.
      }
    }
    let opened;
    try {
      opened = new DatabaseSync(filename);
      opened.exec('PRAGMA busy_timeout = 5000');
      ensureAuditSchema(opened);
      opened.exec(ACCESS_PROJECTION_SCHEMA);
      ensureDevicePolicySchema(opened);
      auditInsert = opened.prepare(AUDIT_INSERT);
      auditGroupInsert = opened.prepare(AUDIT_GROUP_INSERT);
      db = opened;
      return db;
    } catch (error) {
      auditInsert = null;
      auditGroupInsert = null;
      try {
        opened?.close();
      } catch {
        // Preserve the initialization error.
      }
      throw error;
    }
  }

  function enqueueFailureCode(error) {
    if (error instanceof RequestError && typeof error.code === 'string' &&
        ENQUEUE_FAILURE_CODE.test(error.code)) {
      return error.code;
    }
    return 'unavailable';
  }

  function recordEnqueueFailure(database, organizationId, actor, at, event, error) {
    try {
      const safeEvent = safeAuditText(event, 128) ? event : 'unknown';
      writeAuditRow(database, {
        organizationId,
        actor,
        at,
        event: ENQUEUE_FAILURE_EVENT,
        target: ENQUEUE_FAILURE_TARGET,
        summary: `event=${safeEvent} code=${enqueueFailureCode(error)}`,
      });
    } catch {
      // A failure audit must never mask or roll back the primary action.
    }
  }

  function enqueueAuditEvent(database, organizationId, actor, at, event, auditId) {
    let savepointStarted = false;
    try {
      database.exec(`SAVEPOINT ${OUTBOX_SAVEPOINT}`);
      savepointStarted = true;
      const webhookConfig = config.organization?.id === organizationId
        ? config
        : { ...config, organization: { ...(config.organization ?? {}), id: organizationId } };
      const audit = (auditEvent, target, summary) => {
        writeAuditRow(database, {
          organizationId,
          actor,
          at,
          event: auditEvent,
          target,
          summary,
        });
      };
      enqueueWebhook({
        db: database, config: webhookConfig, now: at, event, auditId, audit,
      });
      database.exec(`RELEASE SAVEPOINT ${OUTBOX_SAVEPOINT}`);
    } catch (error) {
      if (savepointStarted) {
        try {
          database.exec(`ROLLBACK TO SAVEPOINT ${OUTBOX_SAVEPOINT}`);
        } catch {
          // Preserve the primary transaction even if savepoint recovery fails.
        }
        try {
          database.exec(`RELEASE SAVEPOINT ${OUTBOX_SAVEPOINT}`);
        } catch {
          // Preserve the primary transaction even if savepoint release fails.
        }
      }
      recordEnqueueFailure(database, organizationId, actor, at, event, error);
    }
  }

  function commitAccessAuditBatch(organizationId, batch) {
    if (batch.length === 0 || batch.length > ACCESS_AUDIT_BATCH_SIZE) {
      throw new Error('Invalid access audit projection batch');
    }
    transact(database => {
      const select = database.prepare(ACCESS_PROJECTION_SELECT);
      const insert = database.prepare(ACCESS_PROJECTION_INSERT);
      for (const item of batch) {
        if (select.get(organizationId, item.projectionId) !== undefined) continue;
        const auditId = writeAuditRow(database, {
          organizationId,
          actor: item.actorKey,
          at: item.at,
          event: 'access.set',
          target: 'console-access',
          summary: 'access updated',
        });
        const written = insert.run(
          organizationId, item.projectionId, auditId, item.actorKey, item.at,
        );
        if (written?.changes !== 1) throw new Error('Console access projection write failed');
        enqueueAuditEvent(database, organizationId, item.actorKey, item.at, 'access.set', auditId);
      }
    });
  }

  function fetchPendingAccessAudits(organizationId) {
    const pending = registry.pendingAccessAudits(organizationId, ACCESS_AUDIT_FETCH_LIMIT);
    if (pending && typeof pending.then === 'function') {
      throw new Error('Pending access audits must be synchronous');
    }
    return normalizePendingAccessAudits(organizationId, pending, ACCESS_AUDIT_FETCH_LIMIT);
  }

  function acknowledgePendingAccessAudits(organizationId, batch) {
    const acknowledged = registry.acknowledgeAccessAudits(
      organizationId, batch.map(item => ({ ...item })),
    );
    if (acknowledged && typeof acknowledged.then === 'function') {
      throw new Error('Access audit acknowledgement must be synchronous');
    }
    return acknowledged === true;
  }

  function drainPendingAccessAudits(organizationId, maxBatches) {
    try {
      for (let index = 0; index < maxBatches; index += 1) {
        const pending = fetchPendingAccessAudits(organizationId);
        if (pending.length === 0) return { complete: true };
        const batch = pending.slice(0, ACCESS_AUDIT_BATCH_SIZE);
        commitAccessAuditBatch(organizationId, batch);
        if (!acknowledgePendingAccessAudits(organizationId, batch)) return { complete: false };
        if (pending.length <= ACCESS_AUDIT_BATCH_SIZE) return { complete: true };
      }
      return { complete: false };
    } catch {
      return { complete: false };
    }
  }

  function withAccessProjectionPending(result, pending) {
    if (!pending) return result;
    if (result !== null && typeof result === 'object' && !Array.isArray(result)) {
      return { ...result, auditProjectionPending: true };
    }
    return result;
  }

  function reconcileDatabase() {
    if (db !== null) return db;
    if (closed) return null;
    const filename = consoleFilename();
    if (filename === ':memory:' || !existsSync(filename)) return null;
    return ensureDb();
  }

  function runSessionReconcile(
    database, at, strictSessionLiveness, onReconciledTerminal = null,
  ) {
    const organizationId = config.organization?.id;
    const audit = (event, target, summary) => {
      const auditId = writeAuditRow(database, {
        organizationId,
        actor: SESSION_RECONCILE_ACTOR,
        at,
        event,
        target,
        summary,
      });
      enqueueAuditEvent(database, organizationId, SESSION_RECONCILE_ACTOR, at, event, auditId);
    };
    const options = {
      db: database,
      config,
      now: at,
      audit,
      isActive: strictSessionLiveness === true
        ? strictConsoleSessionActive
        : consoleSessionActive,
    };
    if (strictSessionLiveness === true) options.strictSessionLiveness = true;
    if (typeof onReconciledTerminal === 'function') {
      options.onReconciledTerminal = onReconciledTerminal;
    }
    reconcileConnectionSessions(options);
  }

  function reconcileSessionsNow() {
    if (!sessionLifetime || closed || reconciling) return;
    const database = reconcileDatabase();
    if (database === null) return;
    const at = currentTime();
    reconciling = true;
    try {
      database.exec('BEGIN IMMEDIATE');
      try {
        runSessionReconcile(database, at, false);
        database.exec('COMMIT');
      } catch (error) {
        try {
          database.exec('ROLLBACK');
        } catch {
          // Preserve the reconciliation error; the connection fails closed on reuse.
        }
        throw error;
      }
    } finally {
      reconciling = false;
    }
  }

  function reconcileBeforeAction() {
    if (!sessionLifetime) return;
    // Clear first so invalidations raised during verification schedule another pass.
    pendingInvalidation = false;
    reconcileSessionsNow();
  }

  function scheduleSessionReconciliation() {
    if (reconciliationQueued || closed) return;
    reconciliationQueued = true;
    queueMicrotask(() => {
      reconciliationQueued = false;
      if (closed) {
        pendingInvalidation = false;
        return;
      }
      if (!pendingInvalidation) return;
      pendingInvalidation = false;
      try {
        reconcileSessionsNow();
      } catch {
        // Invalidation delivery must not surface as an unhandled exception.
      }
    });
  }

  function onSessionInvalidation() {
    try {
      if (!sessionLifetime || closed) return;
      pendingInvalidation = true;
      scheduleSessionReconciliation();
    } catch {
      // Never throw into auth invalidation callbacks.
    }
  }

  function transact(operation, commitOnError = null) {
    const database = ensureDb();
    database.exec('BEGIN IMMEDIATE');
    let result;
    try {
      result = operation(database);
      if (result && typeof result.then === 'function') {
        throw new Error('Console operations must be synchronous');
      }
      database.exec('COMMIT');
    } catch (error) {
      if (commitOnError !== null && commitOnError(error)) {
        try {
          database.exec('COMMIT');
        } catch (commitError) {
          try {
            database.exec('ROLLBACK');
          } catch {
            // Preserve the commit error; the connection fails closed on reuse.
          }
          throw commitError;
        }
        throw error;
      }
      try {
        database.exec('ROLLBACK');
      } catch {
        // Preserve the operation error; the connection fails closed on reuse.
      }
      throw error;
    }
    return result;
  }

  function buildContext(database, access, at, stepUp, options = {}) {
    const admin = access.admin === true;
    const organizationId = access.organizationId;
    const actor = actorKey(access.member);
    const context = {
      db: database,
      member: access.member,
      session: access.session,
      registry,
      config,
      sessionRevision: access.revision,
      actorKey: actor,
      now: at,
      admin,
      stepUp,
      requireAdmin() {
        if (!admin) throw new RequestError(403, 'forbidden');
      },
      audit(event, target, summary, groupId) {
        validateAuditText(event, target, summary);
        if (auditInsert === null) throw new RequestError(503, 'unavailable');
        // Org and actor come only from the authenticated session, never the payload.
        let result;
        if (groupId === undefined) {
          result = auditInsert.run(organizationId, actor, at, event, target, summary);
        } else {
          validateAuditGroupId(groupId);
          if (auditGroupInsert === null) throw new RequestError(503, 'unavailable');
          result = auditGroupInsert.run(
            organizationId, actor, at, event, target, summary, groupId,
          );
        }
        if (result?.changes !== 1) throw new Error('Console audit write failed');
        enqueueAuditEvent(database, organizationId, actor, at, event, auditRowId(result));
      },
    };
    if (options.accessAuditProjection === true) context.accessAuditProjection = true;
    if (options.reconciliationTerminal !== undefined) {
      context.reconciliationTerminal = options.reconciliationTerminal;
    }
    if (sessionLifetime) {
      context.isConsoleSessionActive = options.strictSessionLiveness === true
        ? strictConsoleSessionPeek
        : consoleSessionPeek;
    }
    return context;
  }

  function trustedAudit(database, trustedConfig, fingerprint, at) {
    if (typeof fingerprint !== 'string' || !TRUSTED_FINGERPRINT.test(fingerprint)) {
      throw new RequestError(403, 'forbidden');
    }
    if (!Number.isSafeInteger(at) || at < 0) {
      throw new RequestError(503, 'unavailable');
    }
    if (!database || typeof database.prepare !== 'function') {
      throw new RequestError(503, 'unavailable');
    }
    const organizationId = trustedConfig?.organization?.id;
    // Stable pseudonym for the verified certificate; never store the digest itself.
    const actor = createHash('sha256')
      .update(JSON.stringify(['device-certificate', fingerprint]))
      .digest('hex');
    return (event, target, summary) => {
      const auditId = writeAuditRow(database, {
        organizationId, actor, at, event, target, summary,
      });
      enqueueAuditEvent(database, organizationId, actor, at, event, auditId);
    };
  }

  function recordDeniedAudit(access, action, at, error) {
    const code = deniedErrorCode(action, error);
    if (code === null) return;
    try {
      transact(database => {
        const actor = actorKey(access.member);
        const auditId = writeAuditRow(database, {
          organizationId: access.organizationId,
          actor,
          at,
          event: 'console.denied',
          target: action,
          summary: action === 'modules.change' && error?.status === 409 ? `code=${code} status=409` : `code=${code}`,
        });
        enqueueAuditEvent(database, access.organizationId, actor, at, 'console.denied', auditId);
      });
    } catch {
      // Preserve the original RequestError response.
    }
  }

  async function route(req, res) {
    if (req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
    if (hasServiceBearer(req) || req.headersDistinct.authorization !== undefined) {
      return rejectRequest(res, 401, 'unauthenticated');
    }
    if (req.url !== CONSOLE_PATH) return rejectRequest(res, 400, 'invalid-console-request');
    const origins = req.headersDistinct.origin;
    if (origins?.length !== 1 || origins[0] !== config.origin) {
      return rejectRequest(res, 403, 'forbidden');
    }
    if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
      return rejectRequest(res, 415, 'unsupported-media-type');
    }

    const before = captureAccess(auth, registry, req);
    let body;
    let after;
    try {
      try {
        body = await readJson(req, BODY_LIMIT, 'invalid-report');
      } catch (error) {
        if (error?.code === 'invalid-report') {
          throw new RequestError(Number.isInteger(error.status) ? error.status : 400, 'invalid-console-request');
        }
        throw error;
      }
    } finally {
      // Re-read current authentication after the bounded request body read.
      after = captureAccess(auth, registry, req);
    }
    requireSameAccess(before, after);
    const { action, payload } = parseConsoleBody(body);
    const paginatedApprovalList = action === 'approval.list' &&
      (Object.hasOwn(payload, 'after') || Object.hasOwn(payload, 'historyAfter'));
    const strictApprovalLiveness = sessionLifetime && realDefaultDispatch &&
      action.startsWith('approval.');
    if (strictApprovalLiveness &&
        typeof auth.peekConsoleSessionActive !== 'function') {
      throw new RequestError(503, 'unavailable');
    }
    const deferredApprovalReconcile = strictApprovalLiveness &&
      SESSION_RECONCILE_ACTIONS.has(action) && !paginatedApprovalList;
    if (sessionLifetime && SESSION_RECONCILE_ACTIONS.has(action) &&
        !paginatedApprovalList && !deferredApprovalReconcile) {
      reconcileBeforeAction();
    }

    const projectedAccessAction = accessProjectionAvailable && realDefaultDispatch &&
      (action === 'access.list' || action === 'access.set');
    if (projectedAccessAction) {
      let projectedAuditAt = null;
      let result;
      try {
        projectedAuditAt = currentTime();
        let access = after;
        if (AUTHORITY_SENSITIVE.test(action)) {
          access = captureAccess(auth, registry, req);
          requireSameAccess(after, access);
        }
        const stepUp = captureStepUp(auth, req);
        const at = currentTime();
        projectedAuditAt = at;
        const database = ensureDb();
        const ctx = buildContext(database, access, at, stepUp, {
          accessAuditProjection: action === 'access.set',
        });
        result = dispatchConsole(ctx, action, payload);
        if (result && typeof result.then === 'function') {
          throw new Error('Console operations must be synchronous');
        }
      } catch (error) {
        if (projectedAuditAt !== null) recordDeniedAudit(after, action, projectedAuditAt, error);
        throw error;
      }
      const { complete } = drainPendingAccessAudits(after.organizationId, 1);
      return json(res, 200, {
        scopeRevision: after.scopeRevision,
        data: withAccessProjectionPending(result, !complete),
      });
    }

    if (accessProjectionAvailable && after.admin === true &&
        (action === 'audit.list' || action === 'audit.export')) {
      const { complete } = drainPendingAccessAudits(after.organizationId, AUDIT_DRAIN_BATCHES);
      if (!complete) throw new RequestError(503, 'audit-projection-pending');
    }

    let auditAt = null;
    let result;
    let approvalReconcileAttempted = false;
    let approvalPendingBefore = false;
    try {
      result = transact(database => {
        auditAt = currentTime();
        let access = after;
        if (AUTHORITY_SENSITIVE.test(action)) {
          access = captureAccess(auth, registry, req);
          requireSameAccess(after, access);
        }
        const stepUp = captureStepUp(auth, req);
        const at = currentTime();
        auditAt = at;
        let reconciliationTerminal = null;
        if (deferredApprovalReconcile) {
          approvalPendingBefore = pendingInvalidation;
          pendingInvalidation = false;
          approvalReconcileAttempted = true;
          const requestedId = APPROVAL_RECONCILE_PROOF_ACTIONS.has(action) &&
            typeof payload.requestId === 'string'
            ? payload.requestId
            : null;
          let proof = null;
          const onReconciledTerminal = requestedId === null
            ? null
            : (requestId, state) => {
                if (requestId !== requestedId || proof !== null) return;
                if (state !== 'expired' && state !== 'revoked') return;
                proof = Object.freeze({ requestId, state });
              };
          const wasReconciling = reconciling;
          reconciling = true;
          try {
            runSessionReconcile(database, at, true, onReconciledTerminal);
          } finally {
            reconciling = wasReconciling;
          }
          if (proof !== null && proof.requestId === payload.requestId) {
            reconciliationTerminal = proof;
          }
        }
        const ctx = buildContext(database, access, at, stepUp, {
          strictSessionLiveness: strictApprovalLiveness,
          ...(reconciliationTerminal !== null
            ? { reconciliationTerminal }
            : {}),
        });
        return dispatchConsole(ctx, action, payload);
      }, error => commitsTerminal(action, error));
    } catch (error) {
      if (approvalReconcileAttempted && approvalPendingBefore &&
          !pendingInvalidation && !commitsTerminal(action, error)) {
        pendingInvalidation = true;
        scheduleSessionReconciliation();
      }
      if (auditAt !== null) recordDeniedAudit(after, action, auditAt, error);
      throw error;
    }
    return json(res, 200, {
      scopeRevision: after.scopeRevision,
      data: result === undefined ? null : result,
    });
  }

  function runTransaction(operation, options) {
    if (typeof operation !== 'function') throw new Error('Invalid console transaction');
    // Trusted device consent transactions verify live sessions before mutating handoffs.
    if (sessionLifetime) reconcileBeforeAction();
    const commitTerminal = options !== null && typeof options === 'object' &&
      options.commitTerminal === true;
    return transact(database => {
      const at = currentTime();
      return operation({ db: database, now: at });
    }, commitTerminal ? error => commitsTerminal(null, error, true) : null);
  }

  function runWebhookTransaction(operation) {
    if (typeof operation !== 'function') throw new Error('Invalid console transaction');
    const organizationId = config.organization?.id;
    return transact(database => {
      const at = currentTime();
      const audit = (event, target, summary) => {
        const auditId = writeAuditRow(database, {
          organizationId,
          actor: WEBHOOK_SYSTEM_ACTOR,
          at,
          event,
          target,
          summary,
        });
        enqueueAuditEvent(database, organizationId, WEBHOOK_SYSTEM_ACTOR, at, event, auditId);
      };
      return operation({ db: database, now: at, audit });
    });
  }

  function withDatabase(read) {
    return read(ensureDb());
  }

  function releaseSessionInvalidation() {
    const release = unsubscribeSessionInvalidation;
    unsubscribeSessionInvalidation = null;
    if (release !== null) release();
  }

  function close() {
    if (closed) return;
    closed = true;
    pendingInvalidation = false;
    reconciliationQueued = false;
    releaseSessionInvalidation();
    auditInsert = null;
    auditGroupInsert = null;
    const opened = db;
    db = null;
    opened?.close();
  }

  if (sessionLifetime) {
    const unsubscribe = auth.bindConsoleSessionInvalidation(onSessionInvalidation);
    if (typeof unsubscribe !== 'function') {
      throw new Error('Console session invalidation binding must return an unsubscribe function');
    }
    unsubscribeSessionInvalidation = unsubscribe;
    try {
      const existing = consoleFilename();
      if (existing !== ':memory:' && existsSync(existing)) {
        pendingInvalidation = false;
        try {
          reconcileSessionsNow();
        } catch {
          // Startup cleanup is best-effort; authority actions still reconcile first.
        }
      }
    } catch (error) {
      close();
      throw error;
    }
  }

  return {
    route, runTransaction, runWebhookTransaction, trustedAudit, withDatabase, close,
  };
}
