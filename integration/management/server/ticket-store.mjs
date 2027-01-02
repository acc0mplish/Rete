// Support ticket store (#151-153 shared contract).
//
// Synchronous, SQLite-backed state for public customer support tickets and
// staff-side queue operations. One configured site per store instance.
// Tickets never grant remote device access by themselves; this module only
// records intent, consent flags, codes and ownership transitions.

import { DatabaseSync } from 'node:sqlite';
import { createHash, randomInt, randomUUID } from 'node:crypto';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

const TOPICS = new Set(['apple', 'banana', 'peach', 'grape', 'pineapple']);
const PERMISSION_KEYS = [
  'allowViewScreen',
  'allowMouseKeyboard',
  'allowFileClipboard',
  'enablePrivacyScreen'
];

const TICKET_TTL_MS = 24 * 60 * 60 * 1000;
const CODE_TTL_MS = 5 * 60 * 1000;
const INVITATION_TTL_MS = 10 * 60 * 1000;
const TERMINAL_RETENTION_MS = 24 * 60 * 60 * 1000;

const MAX_LIVE_TICKETS = 500;
const MAX_TICKETS = 2000;
const MAX_ACTIVE_INVITATIONS = 1000;
const MAX_ACTIVE_INVITATIONS_PER_ADVISER = 100;
const CODE_ATTEMPTS = 256;

const MAX_KEY_LENGTH = 512;
const MAX_ID_LENGTH = 200;
const MAX_NAME_LENGTH = 40;
const MAX_NOTE_LENGTH = 500;
const MAX_SESSION_LENGTH = 512;
const INVITATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

const LIVE_STATES_SQL = "('waiting','assigned','active')";
const TERMINAL_STATES_SQL = "('cancelled','closed','expired')";
// Terminal rows that still own host session evidence must be retained until
// the trusted host proves the session stopped.
const PENDING_HOST_SQL = "('starting','connected','stopping','failed')";

const KEY_DOMAIN = 'rete.support.key.v1:';
const REQUEST_DOMAIN = 'rete.support.create.v1:';

const ELIGIBLE = 'eligible';
const INELIGIBLE = 'ineligible';
const UNKNOWN = 'unknown';
const INVALID_INVITATION = Symbol('invalid invitation');

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  key_hash TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  topic TEXT NOT NULL,
  name TEXT NOT NULL,
  note TEXT NOT NULL,
  state TEXT NOT NULL,
  version INTEGER NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  owner_id TEXT,
  code TEXT,
  code_expires_at INTEGER,
  permissions TEXT NOT NULL,
  terminal_at INTEGER
);
CREATE UNIQUE INDEX IF NOT EXISTS idx_support_tickets_site_key
  ON support_tickets (site, key_hash);
CREATE INDEX IF NOT EXISTS idx_support_tickets_site_state
  ON support_tickets (site, state);
CREATE INDEX IF NOT EXISTS idx_support_tickets_site_code
  ON support_tickets (site, code);
CREATE INDEX IF NOT EXISTS idx_support_tickets_site_created
  ON support_tickets (site, created_at);

CREATE TABLE IF NOT EXISTS support_invitations (
  site TEXT NOT NULL,
  code TEXT NOT NULL,
  adviser_id TEXT NOT NULL,
  created_at INTEGER NOT NULL,
  expires_at INTEGER NOT NULL,
  invitation_id TEXT,
  PRIMARY KEY (site, code)
);
CREATE INDEX IF NOT EXISTS idx_support_invitations_site_expires
  ON support_invitations (site, expires_at);

CREATE TABLE IF NOT EXISTS support_members (
  site TEXT NOT NULL,
  id TEXT NOT NULL,
  first_seen_at INTEGER NOT NULL,
  PRIMARY KEY (site, id)
);

CREATE TABLE IF NOT EXISTS support_ticket_state (
  site TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  consent_state TEXT NOT NULL,
  host_state TEXT NOT NULL,
  host_updated_at INTEGER,
  request_version INTEGER,
  request_owner_id TEXT,
  request_deadline INTEGER,
  request_permissions TEXT,
  request_at INTEGER,
  start_version INTEGER,
  start_owner_id TEXT,
  start_deadline INTEGER,
  start_permissions TEXT,
  start_at INTEGER,
  session_id TEXT,
  updated_at INTEGER NOT NULL,
  PRIMARY KEY (site, ticket_id)
);

CREATE TABLE IF NOT EXISTS support_ticket_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  site TEXT NOT NULL,
  ticket_id TEXT NOT NULL,
  action TEXT NOT NULL,
  version INTEGER NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS idx_support_ticket_audit_site_ticket
  ON support_ticket_audit (site, ticket_id, id);
`;

function fail(status, code, message) {
  const err = new Error(message || code);
  err.status = status;
  err.code = code;
  return err;
}

function invalid(message) {
  return fail(400, 'invalid_request', message || 'invalid request');
}

function missing(message) {
  return fail(404, 'not_found', message || 'not found');
}

function conflict(message) {
  return fail(409, 'conflict', message || 'conflict');
}

function limited(message) {
  return fail(429, 'limited', message || 'too many requests');
}

function zeroPermissions() {
  return {
    allowViewScreen: false,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false
  };
}

function zeroPermissionsJson() {
  return JSON.stringify(zeroPermissions());
}

function parseStoredPermissions(raw) {
  const perms = zeroPermissions();
  if (typeof raw === 'string') {
    try {
      const parsed = JSON.parse(raw);
      if (parsed && typeof parsed === 'object' && !Array.isArray(parsed)) {
        for (const key of PERMISSION_KEYS) {
          if (parsed[key] === true) perms[key] = true;
        }
      }
    } catch {
      // Fall through to the all-false default.
    }
  }
  // Mouse/keyboard control is never valid without screen view consent.
  if (perms.allowMouseKeyboard && !perms.allowViewScreen) {
    perms.allowMouseKeyboard = false;
  }
  return perms;
}

function validatePermissionsInput(value) {
  if (!value || typeof value !== 'object' || Array.isArray(value)) {
    throw invalid('permissions must be an object');
  }
  const keys = Object.keys(value);
  if (keys.length !== PERMISSION_KEYS.length) {
    throw invalid('permissions must contain exactly the four consent fields');
  }
  const perms = zeroPermissions();
  for (const key of PERMISSION_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(value, key)) {
      throw invalid('permissions is missing a consent field');
    }
    if (typeof value[key] !== 'boolean') {
      throw invalid('permission values must be booleans');
    }
    perms[key] = value[key];
  }
  if (perms.allowMouseKeyboard && !perms.allowViewScreen) {
    throw invalid('allowMouseKeyboard requires allowViewScreen');
  }
  return perms;
}

function permissionsEqual(a, b) {
  if (!a || !b) return false;
  for (const key of PERMISSION_KEYS) {
    if (a[key] !== b[key]) return false;
  }
  return true;
}

function validateVersion(value) {
  if (!Number.isInteger(value) || value < 0) {
    throw invalid('invalid ticket version');
  }
  return value;
}

function validateOwnerId(value, label = 'ownerId') {
  if (value === null) return null;
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_ID_LENGTH) {
    throw invalid(`invalid ${label}`);
  }
  return value;
}

function validateInvitationId(value) {
  if (typeof value !== 'string' || !INVITATION_ID_PATTERN.test(value)) {
    throw invalid('invalid invitation id');
  }
  return value;
}

function validateSessionId(value) {
  if (typeof value !== 'string' || value.length === 0 || value.length > MAX_SESSION_LENGTH) {
    throw invalid('invalid host session');
  }
  return value;
}

function hashTicketKey(key) {
  return createHash('sha256').update(KEY_DOMAIN).update(key, 'utf8').digest('hex');
}

function hashCreateRequest(payload) {
  return createHash('sha256')
    .update(REQUEST_DOMAIN)
    .update(JSON.stringify([payload.topic, payload.name, payload.note, payload.agentCode]), 'utf8')
    .digest('hex');
}

function normalizeMembers(members, site) {
  if (!Array.isArray(members)) return [];
  const ids = [];
  for (const entry of members) {
    if (typeof entry === 'string') {
      if (entry.length > 0 && entry.length <= MAX_ID_LENGTH) ids.push(entry);
      continue;
    }
    if (entry && typeof entry === 'object' && typeof entry.id === 'string') {
      if (entry.id.length === 0 || entry.id.length > MAX_ID_LENGTH) continue;
      if (entry.site !== undefined && entry.site !== site) continue;
      ids.push(entry.id);
    }
  }
  return [...new Set(ids)];
}

export function openTicketStore(options = {}) {
  if (!options || typeof options !== 'object') {
    throw new Error('openTicketStore requires an options object');
  }
  const { filename, site } = options;
  if (typeof filename !== 'string' || filename.length === 0) {
    throw new Error('openTicketStore requires a filename');
  }
  if (typeof site !== 'string' || site.length === 0 || site.length > MAX_ID_LENGTH) {
    throw new Error('openTicketStore requires a site id');
  }
  const now = options.now === undefined ? Date.now : options.now;
  if (typeof now !== 'function') {
    throw new Error('openTicketStore now must be a function');
  }
  if (
    options.requireConsentVersion !== undefined &&
    typeof options.requireConsentVersion !== 'boolean'
  ) {
    throw new Error('openTicketStore requireConsentVersion must be a boolean');
  }
  const requireConsentVersion = options.requireConsentVersion === true;
  if (
    options.workflowOnly !== undefined &&
    typeof options.workflowOnly !== 'boolean'
  ) {
    throw new Error('openTicketStore workflowOnly must be a boolean');
  }
  const workflowOnly = options.workflowOnly === true;
  const isStaffEligible = options.isStaffEligible;
  if (isStaffEligible !== undefined && typeof isStaffEligible !== 'function') {
    throw new Error('openTicketStore isStaffEligible must be a function');
  }
  // Without a live eligibility checker, a supplied members list is the only
  // source of truth for handoff targets; persisted or previously-seen staff
  // must never authorize a handoff. With a checker, its live verdict is
  // authoritative instead of this static seed list.
  const hasConfiguredMembers = Array.isArray(options.members);
  const seedMembers = normalizeMembers(options.members, site);

  if (filename !== ':memory:' && !filename.startsWith('file:')) {
    try {
      mkdirSync(dirname(filename), { recursive: true });
    } catch {
      // Let SQLite report the real open failure below.
    }
  }

  const db = new DatabaseSync(filename);
  try {
    db.exec('PRAGMA busy_timeout = 5000');
    try {
      db.exec('PRAGMA journal_mode = WAL');
    } catch {
      // In-memory or restricted filesystems may not support WAL.
    }
    db.exec(SCHEMA_SQL);
    // Idempotent upgrade for databases created before invitation ids existed.
    // Legacy invitation rows keep NULL and therefore never verify as active.
    // Serialize the column check, ALTER and index creation so concurrent first
    // opens of the same legacy database cannot both observe a missing column.
    let upgradeInTransaction = false;
    try {
      db.exec('BEGIN IMMEDIATE');
      upgradeInTransaction = true;
      const invitationColumns = db
        .prepare('PRAGMA table_info(support_invitations)')
        .all();
      if (!invitationColumns.some((column) => column.name === 'invitation_id')) {
        db.exec('ALTER TABLE support_invitations ADD COLUMN invitation_id TEXT');
      }
      db.exec(
        `CREATE INDEX IF NOT EXISTS idx_support_invitations_site_invitation
          ON support_invitations (site, invitation_id)`
      );
      db.exec('COMMIT');
      upgradeInTransaction = false;
    } catch (err) {
      if (upgradeInTransaction) {
        try {
          db.exec('ROLLBACK');
        } catch {
          // Ignore rollback failures; the original error wins.
        }
      }
      throw err;
    }
  } catch (err) {
    try {
      db.close();
    } catch {
      // Ignore close failures while reporting the original error.
    }
    throw err;
  }

  let closed = false;

  function ensureOpen() {
    if (closed) throw new Error('ticket store is closed');
  }

  function withTx(fn) {
    db.exec('BEGIN IMMEDIATE');
    let result;
    try {
      // Eligibility verdicts live only as long as this transaction. Each
      // transaction gets a fresh cache, so maintenance and the following
      // operation cannot share a memoized decision after commit.
      result = withEligibilityCache(fn);
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failures; the original error wins.
      }
      throw err;
    }
    try {
      db.exec('COMMIT');
    } catch (err) {
      try {
        db.exec('ROLLBACK');
      } catch {
        // Ignore rollback failures; the original error wins.
      }
      throw err;
    }
    return result;
  }

  function clock() {
    const value = Number(now());
    if (!Number.isFinite(value)) {
      throw new Error('ticket store clock returned a non-finite time');
    }
    return Math.trunc(value);
  }

  // Eligibility is resolved synchronously at most once per actor within a
  // single transaction. withTx installs a fresh cache for each transaction,
  // so no verdict survives commit and maintenance cannot mask an obsolete
  // result for the following operation. A throw or non-boolean answer is
  // "unknown" (never an authoritative removal); legacy mode without a checker
  // treats everything as eligible.
  let activeEligibilityCache = null;

  function withEligibilityCache(fn) {
    const previous = activeEligibilityCache;
    activeEligibilityCache = new Map();
    try {
      return fn();
    } finally {
      activeEligibilityCache = previous;
    }
  }

  function resolveEligibility(id) {
    const cache = activeEligibilityCache;
    if (cache !== null && cache.has(id)) return cache.get(id);
    let verdict = ELIGIBLE;
    if (typeof isStaffEligible === 'function') {
      verdict = UNKNOWN;
      try {
        const value = isStaffEligible(id);
        if (value === true) verdict = ELIGIBLE;
        else if (value === false) verdict = INELIGIBLE;
      } catch {
        verdict = UNKNOWN;
      }
    }
    if (cache !== null) cache.set(id, verdict);
    return verdict;
  }

  // ---- ticket state and audit (kept separate from ticket PII) --------------

  function stateObject(raw) {
    const num = (value) => (value === null || value === undefined ? null : Number(value));
    return {
      consentState: raw.consent_state,
      hostState: raw.host_state,
      hostUpdatedAt: num(raw.host_updated_at),
      requestVersion: num(raw.request_version),
      requestOwnerId: raw.request_owner_id === undefined ? null : raw.request_owner_id,
      requestDeadline: num(raw.request_deadline),
      requestPermissions: raw.request_permissions === undefined ? null : raw.request_permissions,
      requestAt: num(raw.request_at),
      startVersion: num(raw.start_version),
      startOwnerId: raw.start_owner_id === undefined ? null : raw.start_owner_id,
      startDeadline: num(raw.start_deadline),
      startPermissions: raw.start_permissions === undefined ? null : raw.start_permissions,
      startAt: num(raw.start_at),
      sessionId: raw.session_id === undefined ? null : raw.session_id
    };
  }

  function blankState(consentState = 'none') {
    return {
      consentState,
      hostState: 'none',
      hostUpdatedAt: null,
      requestVersion: null,
      requestOwnerId: null,
      requestDeadline: null,
      requestPermissions: null,
      requestAt: null,
      startVersion: null,
      startOwnerId: null,
      startDeadline: null,
      startPermissions: null,
      startAt: null,
      sessionId: null
    };
  }

  function insertState(ticketId, state, t) {
    db.prepare(
      `INSERT INTO support_ticket_state
        (site, ticket_id, consent_state, host_state, host_updated_at,
         request_version, request_owner_id, request_deadline, request_permissions, request_at,
         start_version, start_owner_id, start_deadline, start_permissions, start_at, session_id,
         updated_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
    ).run(
      site,
      ticketId,
      state.consentState,
      state.hostState,
      state.hostUpdatedAt,
      state.requestVersion,
      state.requestOwnerId,
      state.requestDeadline,
      state.requestPermissions,
      state.requestAt,
      state.startVersion,
      state.startOwnerId,
      state.startDeadline,
      state.startPermissions,
      state.startAt,
      state.sessionId,
      t
    );
  }

  function loadState(ticketId) {
    return db
      .prepare('SELECT * FROM support_ticket_state WHERE site = ? AND ticket_id = ?')
      .get(site, ticketId);
  }

  function stateFor(row, t) {
    const existing = loadState(row.id);
    if (existing) return stateObject(existing);
    // Missing lifecycle rows are legacy data. Never infer an active grant
    // from ticket columns alone; the customer must reissue consent.
    const perms = parseStoredPermissions(row.permissions);
    const hadConsent =
      (row.code !== null && row.code !== undefined) ||
      PERMISSION_KEYS.some((key) => perms[key] === true);
    const consentState = row.state === 'expired' && hadConsent ? 'expired' : 'none';
    const state = blankState(consentState);
    insertState(row.id, state, t);
    return state;
  }

  function saveState(ticketId, state, t) {
    db.prepare(
      `UPDATE support_ticket_state
          SET consent_state = ?, host_state = ?, host_updated_at = ?,
              request_version = ?, request_owner_id = ?, request_deadline = ?,
              request_permissions = ?, request_at = ?,
              start_version = ?, start_owner_id = ?, start_deadline = ?,
              start_permissions = ?, start_at = ?, session_id = ?, updated_at = ?
        WHERE site = ? AND ticket_id = ?`
    ).run(
      state.consentState,
      state.hostState,
      state.hostUpdatedAt,
      state.requestVersion,
      state.requestOwnerId,
      state.requestDeadline,
      state.requestPermissions,
      state.requestAt,
      state.startVersion,
      state.startOwnerId,
      state.startDeadline,
      state.startPermissions,
      state.startAt,
      state.sessionId,
      t,
      site,
      ticketId
    );
  }

  function clearRequest(state) {
    state.requestVersion = null;
    state.requestOwnerId = null;
    state.requestDeadline = null;
    state.requestPermissions = null;
    state.requestAt = null;
  }

  function setHostState(state, next, t) {
    if (state.hostState === next) return;
    state.hostState = next;
    state.hostUpdatedAt = t;
  }

  function recordAudit(action, ticketId, version, actor, t) {
    db.prepare(
      'INSERT INTO support_ticket_audit (site, ticket_id, action, version, actor, at) VALUES (?, ?, ?, ?, ?, ?)'
    ).run(site, ticketId, action, version, actor, t);
  }

  function deleteTicketRows(ticketId) {
    db.prepare('DELETE FROM support_ticket_state WHERE site = ? AND ticket_id = ?').run(site, ticketId);
    db.prepare('DELETE FROM support_tickets WHERE site = ? AND id = ?').run(site, ticketId);
  }

  // ---- maintenance (committed atomically before each public operation) ----

  function expireDue(t) {
    const due = db
      .prepare(
        `SELECT * FROM support_tickets
          WHERE site = ? AND state IN ${LIVE_STATES_SQL} AND expires_at <= ?`
      )
      .all(site, t);
    for (const row of due) {
      const state = stateFor(row, t);
      const nextVersion = Number(row.version) + 1;
      db.prepare(
        `UPDATE support_tickets
            SET state = 'expired', permissions = ?, code = NULL, code_expires_at = NULL,
                version = ?, terminal_at = ?
          WHERE site = ? AND id = ? AND state IN ${LIVE_STATES_SQL}`
      ).run(zeroPermissionsJson(), nextVersion, t, site, row.id);
      if (state.consentState === 'granted') state.consentState = 'expired';
      if (state.hostState === 'starting' || state.hostState === 'connected') {
        setHostState(state, 'stopping', t);
      }
      clearRequest(state);
      saveState(row.id, state, t);
      recordAudit('expire', row.id, nextVersion, 'system', t);
    }
  }

  function expireConsent(t) {
    const due = db
      .prepare(
        `SELECT t.* FROM support_tickets t
           JOIN support_ticket_state s
             ON s.site = t.site AND s.ticket_id = t.id
          WHERE t.site = ? AND t.state IN ${LIVE_STATES_SQL}
            AND s.consent_state = 'granted'
            AND t.code_expires_at IS NOT NULL AND t.code_expires_at <= ?`
      )
      .all(site, t);
    for (const row of due) {
      const state = stateFor(row, t);
      if (state.consentState !== 'granted') continue;
      const nextVersion = Number(row.version) + 1;
      const nextState = row.state === 'active' ? 'assigned' : row.state;
      const result = db
        .prepare(
          `UPDATE support_tickets
              SET state = ?, permissions = ?, code = NULL, code_expires_at = NULL,
                  version = ?
            WHERE site = ? AND id = ? AND version = ?`
        )
        .run(
          nextState,
          zeroPermissionsJson(),
          nextVersion,
          site,
          row.id,
          row.version
        );
      if (Number(result.changes) === 0) continue;

      state.consentState = 'expired';
      clearRequest(state);
      if (state.hostState === 'starting' || state.hostState === 'connected') {
        setHostState(state, 'stopping', t);
      }
      saveState(row.id, state, t);
      recordAudit('consent_expired', row.id, nextVersion, 'system', t);
    }
  }

  // Authoritatively offboarded/disabled advisers lose ownership of live
  // tickets and any outstanding invitations. Pending host stop evidence is
  // preserved exactly like every other ownership transition.
  function offboardIneligible(t) {
    if (typeof isStaffEligible !== 'function') return;
    const candidates = new Set();
    const ownerRows = db
      .prepare(
        `SELECT DISTINCT owner_id AS id FROM support_tickets
          WHERE site = ? AND state IN ('assigned','active') AND owner_id IS NOT NULL`
      )
      .all(site);
    for (const row of ownerRows) {
      if (typeof row.id === 'string' && row.id.length > 0) candidates.add(row.id);
    }
    const invitationRows = db
      .prepare(
        'SELECT DISTINCT adviser_id AS id FROM support_invitations WHERE site = ? AND expires_at > ?'
      )
      .all(site, t);
    for (const row of invitationRows) {
      if (typeof row.id === 'string' && row.id.length > 0) candidates.add(row.id);
    }
    for (const id of candidates) {
      if (resolveEligibility(id) !== INELIGIBLE) continue;
      const owned = db
        .prepare(
          `SELECT * FROM support_tickets
            WHERE site = ? AND state IN ('assigned','active') AND owner_id = ?`
        )
        .all(site, id);
      for (const row of owned) {
        const state = stateFor(row, t);
        const nextVersion = Number(row.version) + 1;
        const result = db
          .prepare(
            `UPDATE support_tickets
                SET state = 'waiting', owner_id = NULL, permissions = ?, code = NULL,
                    code_expires_at = NULL, version = ?
              WHERE site = ? AND id = ? AND version = ? AND state IN ('assigned','active')`
          )
          .run(zeroPermissionsJson(), nextVersion, site, row.id, row.version);
        if (Number(result.changes) === 0) continue;
        state.consentState = 'none';
        clearRequest(state);
        if (state.hostState === 'starting' || state.hostState === 'connected') {
          setHostState(state, 'stopping', t);
        }
        saveState(row.id, state, t);
        recordAudit('offboard', row.id, nextVersion, 'system', t);
      }
      db.prepare('DELETE FROM support_invitations WHERE site = ? AND adviser_id = ?').run(site, id);
    }
  }

  function purgeTerminal(t) {
    const cutoffs = db
      .prepare(
        `SELECT t.id FROM support_tickets t
           LEFT JOIN support_ticket_state s
             ON s.site = t.site AND s.ticket_id = t.id
          WHERE t.site = ? AND t.state IN ${TERMINAL_STATES_SQL}
            AND t.terminal_at IS NOT NULL AND t.terminal_at <= ?
            AND (s.host_state IS NULL OR s.host_state NOT IN ${PENDING_HOST_SQL})`
      )
      .all(site, t - TERMINAL_RETENTION_MS);
    for (const row of cutoffs) deleteTicketRows(row.id);
  }

  function purgeInvitations(t) {
    db.prepare('DELETE FROM support_invitations WHERE site = ? AND expires_at <= ?').run(site, t);
  }

  function maintain(t) {
    expireDue(t);
    offboardIneligible(t);
    expireConsent(t);
    purgeTerminal(t);
    purgeInvitations(t);
  }

  // ---- row helpers ---------------------------------------------------------

  function rowToTicket(row, t) {
    const state = stateFor(row, t);
    return {
      id: row.id,
      topic: row.topic,
      state: row.state,
      version: Number(row.version),
      createdAt: Number(row.created_at),
      expiresAt: Number(row.expires_at),
      ownerId: row.owner_id === null || row.owner_id === undefined ? null : row.owner_id,
      code: row.code === null || row.code === undefined ? null : row.code,
      codeExpiresAt:
        row.code_expires_at === null || row.code_expires_at === undefined
          ? null
          : Number(row.code_expires_at),
      permissions: parseStoredPermissions(row.permissions),
      hostState: state.hostState,
      hostUpdatedAt: state.hostUpdatedAt,
      consentState: state.consentState
    };
  }

  // Owners see the full staff record; everybody else (including the queue
  // before a claim, and a previous owner right after a handoff) only sees
  // queue metadata without PII, support code or consent flags.
  function staffView(actor, row, t) {
    const ticket = rowToTicket(row, t);
    if (row.owner_id !== null && row.owner_id !== undefined && row.owner_id === actor.id) {
      return { ...ticket, name: row.name, note: row.note };
    }
    return {
      ...ticket,
      code: null,
      codeExpiresAt: null,
      permissions: zeroPermissions(),
      consentState: 'none',
      hostUpdatedAt: null,
      name: '',
      note: ''
    };
  }

  function loadTicketById(id) {
    return db.prepare('SELECT * FROM support_tickets WHERE site = ? AND id = ?').get(site, id);
  }

  function loadTicketByKeyHash(keyHash) {
    return db
      .prepare('SELECT * FROM support_tickets WHERE site = ? AND key_hash = ?')
      .get(site, keyHash);
  }

  function countTickets(whereSql, ...params) {
    const row = db
      .prepare(`SELECT COUNT(*) AS count FROM support_tickets WHERE site = ? ${whereSql}`)
      .get(site, ...params);
    return Number(row.count);
  }

  // ---- input validation ----------------------------------------------------

  function requireBodyObject(body) {
    if (!body || typeof body !== 'object' || Array.isArray(body)) {
      throw invalid('request body must be an object');
    }
    return body;
  }

  function validateKey(value) {
    if (typeof value !== 'string' || value.length === 0 || value.length > MAX_KEY_LENGTH) {
      throw invalid('invalid ticket key');
    }
    return value;
  }

  function validateText(value, label, maxLength) {
    if (value === undefined || value === null) return '';
    if (typeof value !== 'string') throw invalid(`${label} must be a string`);
    if (value.length > maxLength) throw invalid(`${label} is too long`);
    return value;
  }

  function normalizeCreateBody(body) {
    const topic = body.topic;
    if (typeof topic !== 'string' || !TOPICS.has(topic)) {
      throw invalid('invalid support topic');
    }
    const name = validateText(body.name, 'name', MAX_NAME_LENGTH);
    const note = validateText(body.note, 'note', MAX_NOTE_LENGTH);
    let agentCode = body.agentCode;
    if (agentCode === undefined || agentCode === null) agentCode = '';
    if (typeof agentCode !== 'string') throw invalid('agentCode must be a string');
    if (agentCode !== '' && !/^[0-9]{6}$/.test(agentCode)) {
      throw invalid('agentCode must be six digits');
    }
    return { topic, name, note, agentCode };
  }

  function validateActor(actor) {
    if (!actor || typeof actor !== 'object' || Array.isArray(actor)) {
      throw invalid('invalid actor');
    }
    if (typeof actor.id !== 'string' || actor.id.length === 0 || actor.id.length > MAX_ID_LENGTH) {
      throw invalid('invalid actor id');
    }
    if (typeof actor.site !== 'string' || actor.site.length === 0) {
      throw invalid('invalid actor site');
    }
    if (actor.site !== site) {
      throw missing('actor is not a member of this site');
    }
    return actor;
  }

  function rememberMember(actor, t) {
    db.prepare('INSERT OR IGNORE INTO support_members (site, id, first_seen_at) VALUES (?, ?, ?)').run(
      site,
      actor.id,
      t
    );
  }

  function isScopedMember(memberId) {
    if (hasConfiguredMembers) return seedMembers.includes(memberId);
    return Boolean(
      db.prepare('SELECT 1 AS found FROM support_members WHERE site = ? AND id = ?').get(site, memberId)
    );
  }

  // ---- code generation (invariants: unique among live numbers) -------------

  function issueSupportCode(excludeCode = null) {
    const check = db.prepare(
      `SELECT 1 AS found FROM support_tickets
        WHERE site = ? AND code = ? AND state IN ${LIVE_STATES_SQL} LIMIT 1`
    );
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const candidate = String(randomInt(10000000, 100000000));
      if (excludeCode !== null && candidate === excludeCode) continue;
      if (!check.get(site, candidate)) return candidate;
    }
    throw limited('support code space exhausted');
  }

  function issueAgentCode() {
    const check = db.prepare('SELECT 1 AS found FROM support_invitations WHERE site = ? AND code = ? LIMIT 1');
    for (let attempt = 0; attempt < CODE_ATTEMPTS; attempt += 1) {
      const candidate = String(randomInt(100000, 1000000));
      if (!check.get(site, candidate)) return candidate;
    }
    throw limited('invitation code space exhausted');
  }

  // ---- customer operations -------------------------------------------------

  function ensureTicketCapacity() {
    const live = countTickets(`AND state IN ${LIVE_STATES_SQL}`);
    if (live >= MAX_LIVE_TICKETS) throw limited('live ticket capacity reached');

    let total = countTickets('');
    if (total < MAX_TICKETS) return;

    const excess = total - MAX_TICKETS + 1;
    const victims = db
      .prepare(
        `SELECT t.id FROM support_tickets t
           LEFT JOIN support_ticket_state s
             ON s.site = t.site AND s.ticket_id = t.id
          WHERE t.site = ? AND t.state IN ${TERMINAL_STATES_SQL}
            AND (s.host_state IS NULL OR s.host_state NOT IN ${PENDING_HOST_SQL})
          ORDER BY COALESCE(t.terminal_at, t.created_at) ASC, t.id ASC
          LIMIT ?`
      )
      .all(site, excess);
    for (const row of victims) deleteTicketRows(row.id);

    total = countTickets('');
    if (total >= MAX_TICKETS) throw limited('ticket capacity reached');
  }

  function createTicket(body, t) {
    const key = validateKey(body.key);
    const payload = normalizeCreateBody(body);
    const keyHash = hashTicketKey(key);
    const requestHash = hashCreateRequest(payload);

    // Idempotent retry: the same browser key returns the same ticket; the
    // same key with a different payload is a conflict.
    const existing = loadTicketByKeyHash(keyHash);
    if (existing) {
      if (existing.request_hash !== requestHash) {
        throw conflict('ticket key was already used with a different request');
      }
      return rowToTicket(existing, t);
    }

    let invitation = null;
    if (payload.agentCode !== '') {
      invitation = db
        .prepare('SELECT * FROM support_invitations WHERE site = ? AND code = ? AND expires_at > ?')
        .get(site, payload.agentCode, t);
      if (!invitation) throw invalid('agentCode is not an active invitation');
      if (typeof isStaffEligible === 'function') {
        const verdict = resolveEligibility(invitation.adviser_id);
        if (verdict === INELIGIBLE) {
          db.prepare('DELETE FROM support_invitations WHERE site = ? AND adviser_id = ?').run(
            site,
            invitation.adviser_id
          );
          return INVALID_INVITATION;
        }
        if (verdict !== ELIGIBLE) {
          throw conflict('staff eligibility is unavailable');
        }
      }
    }

    ensureTicketCapacity();

    const id = randomUUID();
    const createdAt = t;
    const expiresAt = t + TICKET_TTL_MS;
    let state = 'waiting';
    let ownerId = null;
    const code = null;
    const codeExpiresAt = null;

    if (invitation) {
      // Invitations are one-time and auto-assign to the issuing adviser.
      // Creating a ticket (invited or not) never issues a support code.
      state = 'assigned';
      ownerId = invitation.adviser_id;
    }

    db.prepare(
      `INSERT INTO support_tickets
        (id, site, key_hash, request_hash, topic, name, note, state, version,
         created_at, expires_at, owner_id, code, code_expires_at, permissions, terminal_at)
       VALUES (?, ?, ?, ?, ?, ?, ?, ?, 1, ?, ?, ?, ?, ?, ?, NULL)`
    ).run(
      id,
      site,
      keyHash,
      requestHash,
      payload.topic,
      payload.name,
      payload.note,
      state,
      createdAt,
      expiresAt,
      ownerId,
      code,
      codeExpiresAt,
      zeroPermissionsJson()
    );

    if (invitation) {
      db.prepare('DELETE FROM support_invitations WHERE site = ? AND code = ?').run(site, invitation.code);
    }

    insertState(id, blankState('none'), t);
    recordAudit('create', id, 1, 'customer', t);
    return rowToTicket(loadTicketById(id), t);
  }

  function statusTicket(body, t) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    return rowToTicket(row, t);
  }

  function cancelTicket(body, t) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    const state = stateFor(row, t);
    if (row.state === 'cancelled') return rowToTicket(row, t);
    if (row.state === 'closed' || row.state === 'expired') {
      throw conflict('ticket is already finished');
    }
    const nextVersion = Number(row.version) + 1;
    db.prepare(
      `UPDATE support_tickets
          SET state = 'cancelled', permissions = ?, code = NULL, code_expires_at = NULL,
              version = ?, terminal_at = ?
        WHERE site = ? AND id = ? AND state IN ${LIVE_STATES_SQL}`
    ).run(zeroPermissionsJson(), nextVersion, t, site, row.id);
    if (state.consentState === 'granted') state.consentState = 'expired';
    if (state.hostState === 'starting' || state.hostState === 'connected') {
      setHostState(state, 'stopping', t);
    }
    clearRequest(state);
    saveState(row.id, state, t);
    recordAudit('cancel', row.id, nextVersion, 'customer', t);
    return rowToTicket(loadTicketById(row.id), t);
  }

  function readConsentTarget(body, row, required) {
    const hasVersion = body.version !== undefined;
    const hasOwner = body.ownerId !== undefined;
    if (!hasVersion && !hasOwner && !required) {
      return null;
    }
    if (!hasVersion || !hasOwner) {
      throw invalid('version and ownerId are required together');
    }
    const version = validateVersion(body.version);
    const ownerId = validateOwnerId(body.ownerId);
    if (version !== Number(row.version)) throw conflict('ticket version mismatch');
    const currentOwner =
      row.owner_id === null || row.owner_id === undefined ? null : row.owner_id;
    if (ownerId !== currentOwner) throw conflict('ticket owner mismatch');
    return { version, ownerId };
  }

  function issuePermissions(body, t) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    const next = validatePermissionsInput(body.permissions);
    readConsentTarget(body, row, requireConsentVersion);

    if (row.state === 'cancelled' || row.state === 'closed' || row.state === 'expired') {
      throw conflict('ticket is not accepting permissions');
    }

    // Every explicit issue rotates to a fresh eight-digit code valid for five
    // minutes and advances the version, even when the consent set is
    // unchanged or all false and even before the ticket is claimed. An active
    // session drops back to 'assigned' so the owner must start again with the
    // new consent set and code.
    const code = issueSupportCode(row.code);
    const nextVersion = Number(row.version) + 1;
    const nextState = row.state === 'active' ? 'assigned' : row.state;
    const state = stateFor(row, t);
    const deadline = t + CODE_TTL_MS;
    db.prepare(
      `UPDATE support_tickets
          SET state = ?, permissions = ?, code = ?, code_expires_at = ?,
              version = ?
        WHERE site = ? AND id = ?`
    ).run(nextState, JSON.stringify(next), code, deadline, nextVersion, site, row.id);

    state.consentState = 'granted';
    state.requestVersion = nextVersion;
    state.requestOwnerId =
      row.owner_id === null || row.owner_id === undefined ? null : row.owner_id;
    state.requestDeadline = deadline;
    state.requestPermissions = JSON.stringify(next);
    state.requestAt = t;

    if (state.hostState === 'starting' || state.hostState === 'connected') {
      setHostState(state, 'stopping', t);
    }
    saveState(row.id, state, t);
    recordAudit('issue', row.id, nextVersion, 'customer', t);
    return rowToTicket(loadTicketById(row.id), t);
  }

  function revokePermissions(body, t) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    readConsentTarget(body, row, true);
    if (row.state === 'cancelled' || row.state === 'closed' || row.state === 'expired') {
      throw conflict('ticket is already finished');
    }

    const wasActive = row.state === 'active';
    const nextVersion = Number(row.version) + 1;
    const nextState = wasActive ? 'assigned' : row.state;
    const state = stateFor(row, t);
    db.prepare(
      `UPDATE support_tickets
          SET state = ?, permissions = ?, code = NULL, code_expires_at = NULL,
              version = ?
        WHERE site = ? AND id = ?`
    ).run(nextState, zeroPermissionsJson(), nextVersion, site, row.id);

    state.consentState = 'revoked';
    clearRequest(state);
    if (state.hostState === 'starting' || state.hostState === 'connected') {
      setHostState(state, 'stopping', t);
    }
    saveState(row.id, state, t);
    recordAudit('revoke', row.id, nextVersion, 'customer', t);
    return rowToTicket(loadTicketById(row.id), t);
  }

  // ---- staff operations ----------------------------------------------------

  function listTickets(actor, t) {
    const rows = db
      .prepare('SELECT * FROM support_tickets WHERE site = ? ORDER BY created_at ASC, id ASC')
      .all(site);
    return rows.map((row) => staffView(actor, row, t));
  }

  function invite(actor, t) {
    const activeForAdviser = Number(
      db
        .prepare('SELECT COUNT(*) AS count FROM support_invitations WHERE site = ? AND adviser_id = ?')
        .get(site, actor.id).count
    );
    if (activeForAdviser >= MAX_ACTIVE_INVITATIONS_PER_ADVISER) {
      throw limited('too many active invitations for this adviser');
    }
    const activeTotal = Number(
      db.prepare('SELECT COUNT(*) AS count FROM support_invitations WHERE site = ?').get(site).count
    );
    if (activeTotal >= MAX_ACTIVE_INVITATIONS) throw limited('invitation capacity reached');

    const agentCode = issueAgentCode();
    const invitationId = randomUUID();
    const expiresAt = t + INVITATION_TTL_MS;
    db.prepare(
      `INSERT INTO support_invitations
        (site, code, adviser_id, created_at, expires_at, invitation_id)
       VALUES (?, ?, ?, ?, ?, ?)`
    ).run(site, agentCode, actor.id, t, expiresAt, invitationId);
    return { agentCode, expiresAt, invitationId };
  }

  function invitationIsActive(actor, invitationId, t) {
    return Boolean(
      db
        .prepare(
          `SELECT 1 AS found FROM support_invitations
            WHERE site = ? AND invitation_id = ? AND adviser_id = ? AND expires_at > ?
            LIMIT 1`
        )
        .get(site, invitationId, actor.id, t)
    );
  }

  function transition(actor, body, t) {
    const action = body.action;
    if (typeof body.id !== 'string' || body.id.length === 0 || body.id.length > MAX_ID_LENGTH) {
      throw invalid('invalid ticket id');
    }
    if (!Number.isInteger(body.version) || body.version < 0) {
      throw invalid('invalid ticket version');
    }
    const id = body.id;
    const version = body.version;

    const row = loadTicketById(id);
    if (!row) throw missing('ticket not found');

    if (action === 'claim') {
      if (row.state !== 'waiting') throw conflict('ticket is not waiting');
      if (row.version !== version) throw conflict('ticket version mismatch');
      const state = stateFor(row, t);
      const nextVersion = Number(row.version) + 1;
      if (requireConsentVersion) {
        // A grant issued while the ticket was waiting is unowned and cannot
        // bind the claiming adviser; invalidate it so fresh owner-bound
        // consent is required before start.
        db.prepare(
          `UPDATE support_tickets
              SET state = 'assigned', owner_id = ?, code = NULL, code_expires_at = NULL,
                  permissions = ?, version = ?
            WHERE site = ? AND id = ?`
        ).run(actor.id, zeroPermissionsJson(), nextVersion, site, id);
        state.consentState = 'none';
        clearRequest(state);
      } else {
        // Claiming never issues a code: any code and consent set the customer
        // already issued before the claim are preserved as-is.
        db.prepare(
          `UPDATE support_tickets
              SET state = 'assigned', owner_id = ?, version = ?
            WHERE site = ? AND id = ?`
        ).run(actor.id, nextVersion, site, id);
      }
      saveState(id, state, t);
      recordAudit('claim', id, nextVersion, actor.id, t);
      return staffView(actor, loadTicketById(id), t);
    }

    if (action === 'start') {
      if (row.state !== 'assigned') throw conflict('ticket is not assigned');
      if (row.owner_id !== actor.id) throw missing('ticket is not owned by this adviser');
      if (row.version !== version) throw conflict('ticket version mismatch');
      if (typeof row.code !== 'string' || !/^[0-9]{8}$/.test(row.code)) {
        throw conflict('ticket has no valid support code');
      }
      if (
        row.code_expires_at === null ||
        row.code_expires_at === undefined ||
        t >= Number(row.code_expires_at)
      ) {
        throw conflict('support code has expired');
      }
      const perms = parseStoredPermissions(row.permissions);
      if (perms.allowViewScreen !== true) {
        throw conflict('view consent has not been granted');
      }
      const state = stateFor(row, t);
      if (state.consentState !== 'granted') {
        throw conflict('customer consent is not active');
      }
      if (requireConsentVersion) {
        const grantPermissions =
          state.requestPermissions === null
            ? null
            : parseStoredPermissions(state.requestPermissions);
        if (
          state.requestAt === null ||
          state.requestVersion === null ||
          state.requestOwnerId === null ||
          state.requestDeadline === null ||
          state.requestVersion !== Number(row.version) ||
          state.requestOwnerId !== actor.id ||
          state.requestDeadline !== Number(row.code_expires_at) ||
          grantPermissions === null ||
          !permissionsEqual(grantPermissions, perms) ||
          !permissionsEqual(grantPermissions, parseStoredPermissions(row.permissions))
        ) {
          throw conflict('customer consent must be reissued for this owner and version');
        }
      }
      if (state.hostState !== 'none' && state.hostState !== 'stopped') {
        throw conflict('previous host session must stop first');
      }
      // Without a native host consumer, starting would leave an orphaned
      // binding forever. Reject only after every normal guard has passed and
      // before creating a session, a start audit row, or advancing the version.
      if (workflowOnly) {
        throw fail(503, 'host-unavailable', 'host session start is unavailable');
      }
      const nextVersion = Number(row.version) + 1;
      db.prepare(
        "UPDATE support_tickets SET state = 'active', version = ? WHERE site = ? AND id = ?"
      ).run(nextVersion, site, id);

      // Bind the trusted host session before returning. The identifier is
      // server-generated and never reused; only hostIntent() exposes it.
      state.startVersion = nextVersion;
      state.startOwnerId = actor.id;
      state.startDeadline = Number(row.code_expires_at);
      state.startPermissions = JSON.stringify(perms);
      state.startAt = t;
      state.sessionId = randomUUID();
      setHostState(state, 'starting', t);
      saveState(id, state, t);
      recordAudit('start', id, nextVersion, actor.id, t);
      return staffView(actor, loadTicketById(id), t);
    }

    if (action === 'handoff') {
      const to = body.to;
      if (typeof to !== 'string' || to.length === 0 || to.length > MAX_ID_LENGTH) {
        throw invalid('invalid handoff target');
      }
      if (to === actor.id) throw invalid('handoff target must be another adviser');
      if (row.state !== 'assigned' && row.state !== 'active') {
        throw conflict('ticket cannot be handed off');
      }
      if (row.owner_id !== actor.id) throw missing('ticket is not owned by this adviser');
      if (row.version !== version) throw conflict('ticket version mismatch');
      if (typeof isStaffEligible === 'function') {
        // The current authenticated checker validates the full configured
        // directory, dynamic scope, support grant and expiry, so a stale
        // static seed list must never veto a live eligible target.
        const verdict = resolveEligibility(to);
        if (verdict === INELIGIBLE) {
          throw missing('handoff target is not an eligible staff member');
        }
        if (verdict !== ELIGIBLE) {
          throw conflict('handoff target eligibility is unavailable');
        }
      } else if (!isScopedMember(to)) {
        // Without a live checker the static or remembered membership list
        // remains the only handoff boundary.
        throw missing('handoff target is not a configured site member');
      }

      // Reset to assigned for the new owner: handoff clears the support code
      // and its expiry and wipes consent. It never issues a code; the customer
      // must explicitly issue fresh consent before the new owner can start.
      const state = stateFor(row, t);
      const nextVersion = Number(row.version) + 1;
      db.prepare(
        `UPDATE support_tickets
            SET state = 'assigned', owner_id = ?, code = NULL, code_expires_at = NULL,
                permissions = ?, version = ?
          WHERE site = ? AND id = ?`
      ).run(to, zeroPermissionsJson(), nextVersion, site, id);

      state.consentState = 'none';
      clearRequest(state);
      if (state.hostState === 'starting' || state.hostState === 'connected') {
        setHostState(state, 'stopping', t);
      }
      saveState(id, state, t);
      recordAudit('handoff', id, nextVersion, actor.id, t);
      return staffView(actor, loadTicketById(id), t);
    }

    if (action === 'close') {
      if (row.state !== 'assigned' && row.state !== 'active') {
        throw conflict('ticket cannot be closed');
      }
      if (row.owner_id !== actor.id) throw missing('ticket is not owned by this adviser');
      if (row.version !== version) throw conflict('ticket version mismatch');
      const state = stateFor(row, t);
      const nextVersion = Number(row.version) + 1;
      db.prepare(
        `UPDATE support_tickets
            SET state = 'closed', permissions = ?, code = NULL, code_expires_at = NULL,
                version = ?, terminal_at = ?
          WHERE site = ? AND id = ?`
      ).run(zeroPermissionsJson(), nextVersion, t, site, id);
      if (state.consentState === 'granted') state.consentState = 'expired';
      if (state.hostState === 'starting' || state.hostState === 'connected') {
        setHostState(state, 'stopping', t);
      }
      clearRequest(state);
      saveState(id, state, t);
      recordAudit('close', id, nextVersion, actor.id, t);
      return staffView(actor, loadTicketById(id), t);
    }

    throw invalid('unknown support action');
  }

  // A bound host session remains healthy only while the ticket is active, the
  // current owner/version/permissions still match the trusted start binding,
  // and the consent is granted and unexpired.
  function bindingStillGranted(row, state, t) {
    if (row.state !== 'active') return false;
    if (state.consentState !== 'granted') return false;
    if (
      state.startVersion === null ||
      state.startOwnerId === null ||
      state.startDeadline === null ||
      state.startPermissions === null ||
      state.sessionId === null
    ) {
      return false;
    }
    if (Number(row.version) !== state.startVersion) return false;
    if (row.owner_id !== state.startOwnerId) return false;
    if (state.startDeadline <= t) return false;
    if (Number(row.expires_at) <= t) return false;
    if (
      row.code_expires_at === null ||
      row.code_expires_at === undefined ||
      Number(row.code_expires_at) !== state.startDeadline
    ) {
      return false;
    }
    const currentPerms = parseStoredPermissions(row.permissions);
    const startPerms = parseStoredPermissions(state.startPermissions);
    if (currentPerms.allowViewScreen !== true) return false;
    if (!permissionsEqual(currentPerms, startPerms)) return false;
    if (state.requestPermissions === null) return false;
    const requestPerms = parseStoredPermissions(state.requestPermissions);
    if (!permissionsEqual(requestPerms, currentPerms)) return false;
    if (requireConsentVersion) {
      if (
        state.requestAt === null ||
        state.requestVersion === null ||
        state.requestOwnerId === null ||
        state.requestDeadline === null ||
        state.requestVersion + 1 !== state.startVersion ||
        state.requestOwnerId !== state.startOwnerId ||
        state.requestDeadline !== state.startDeadline
      ) {
        return false;
      }
    }
    return true;
  }

  // Trusted internal host-intent path. Never exposed through customer() or
  // advisor() results. Maintains ticket lifecycle first; returns the bound
  // host session evidence or null when no host action is pending, including a
  // healthy connected session.
  function hostIntent(ticketId) {
    ensureOpen();
    if (
      typeof ticketId !== 'string' ||
      ticketId.length === 0 ||
      ticketId.length > MAX_ID_LENGTH
    ) {
      throw invalid('invalid ticket id');
    }
    withTx(() => {
      maintain(clock());
    });
    return withTx(() => {
      const t = clock();
      const row = loadTicketById(ticketId);
      if (!row) return null;
      const raw = loadState(row.id);
      if (!raw) return null;
      const state = stateObject(raw);
      if (
        state.startVersion === null ||
        state.startOwnerId === null ||
        state.startDeadline === null ||
        state.startPermissions === null ||
        state.sessionId === null
      ) {
        return null;
      }
      const binding = {
        id: row.id,
        version: state.startVersion,
        ownerId: state.startOwnerId,
        sessionId: state.sessionId,
        permissions: parseStoredPermissions(state.startPermissions),
        deadline: state.startDeadline
      };
      const stopIntent = () => ({ ...binding, action: 'stop' });

      // Stopping/failed sessions always need an explicit stop of the exact
      // original binding, even after revocation, expiry or offboarding.
      if (state.hostState === 'stopping' || state.hostState === 'failed') {
        return stopIntent();
      }
      if (state.hostState === 'connected') {
        if (!bindingStillGranted(row, state, t)) return stopIntent();
        if (
          typeof isStaffEligible === 'function' &&
          resolveEligibility(state.startOwnerId) === INELIGIBLE
        ) {
          return stopIntent();
        }
        // Healthy connected sessions need no host action. A transient
        // UNKNOWN eligibility answer is not an invalidation.
        return null;
      }
      if (state.hostState === 'starting') {
        if (!bindingStillGranted(row, state, t)) return stopIntent();
        if (typeof isStaffEligible === 'function') {
          const verdict = resolveEligibility(state.startOwnerId);
          if (verdict === UNKNOWN) return null;
          if (verdict !== ELIGIBLE) return stopIntent();
        }
        return { ...binding, action: 'start' };
      }
      return null;
    });
  }

  // Trusted internal confirmation path for scoped device workflows. Returns
  // the exact private host session id only for the current eligible owner's
  // active, connected, unexpired, unrevoked session. Never exposed on public
  // ticket projections or a browser endpoint.
  function confirmedSession(actor, ticketId, version) {
    ensureOpen();
    if (!actor || typeof actor !== 'object' || Array.isArray(actor)) return null;
    if (
      typeof actor.id !== 'string' ||
      actor.id.length === 0 ||
      actor.id.length > MAX_ID_LENGTH
    ) {
      return null;
    }
    if (typeof actor.site !== 'string' || actor.site !== site) return null;
    if (
      typeof ticketId !== 'string' ||
      ticketId.length === 0 ||
      ticketId.length > MAX_ID_LENGTH
    ) {
      return null;
    }
    if (!Number.isInteger(version) || version < 0) return null;
    withTx(() => {
      maintain(clock());
    });
    return withTx(() => {
      const t = clock();
      const row = loadTicketById(ticketId);
      if (!row) return null;
      if (row.owner_id !== actor.id) return null;
      if (row.state !== 'active') return null;
      if (Number(row.version) !== version) return null;
      const raw = loadState(row.id);
      if (!raw) return null;
      const state = stateObject(raw);
      if (state.hostState !== 'connected') return null;
      if (state.consentState !== 'granted') return null;
      if (state.startOwnerId !== actor.id) return null;
      if (state.startVersion !== version) return null;
      if (!bindingStillGranted(row, state, t)) return null;
      if (typeof state.sessionId !== 'string' || state.sessionId.length === 0) {
        return null;
      }
      if (
        typeof isStaffEligible === 'function' &&
        resolveEligibility(actor.id) !== ELIGIBLE
      ) {
        return null;
      }
      return state.sessionId;
    });
  }

  // Trusted internal host-receipt path. Never exposed through customer() or
  // advisor(): only native host evidence can move host_state to connected,
  // stopped or failed.
  function confirmHost(payload) {
    ensureOpen();
    withTx(() => {
      maintain(clock());
    });
    return withTx(() => {
      const t = clock();
      const input = requireBodyObject(payload);
      if (
        typeof input.id !== 'string' ||
        input.id.length === 0 ||
        input.id.length > MAX_ID_LENGTH
      ) {
        throw invalid('invalid ticket id');
      }
      const version = validateVersion(input.version);
      const ownerId = validateOwnerId(input.ownerId, 'host owner');
      if (ownerId === null) throw invalid('invalid host owner');
      const sessionId = validateSessionId(input.sessionId);
      const outcome = input.outcome;
      if (outcome !== 'connected' && outcome !== 'stopped' && outcome !== 'failed') {
        throw invalid('invalid host outcome');
      }
      const receiptPerms = validatePermissionsInput(input.permissions);
      const row = loadTicketById(input.id);
      if (!row) throw missing('ticket not found');
      const state = stateFor(row, t);

      if (outcome === 'connected' || outcome === 'failed') {
        if (row.state !== 'active') throw conflict('ticket is not active');
        if (state.consentState !== 'granted') throw conflict('customer consent is not active');
        if (state.hostState !== 'starting') throw conflict('ticket has no pending host start');
        if (
          state.startVersion === null ||
          state.startOwnerId === null ||
          state.startDeadline === null ||
          state.startPermissions === null ||
          state.sessionId === null
        ) {
          throw conflict('ticket has no trusted start binding');
        }
        if (
          version !== state.startVersion ||
          Number(row.version) !== state.startVersion
        ) {
          throw conflict('host receipt does not match the current start version');
        }
        if (ownerId !== state.startOwnerId || row.owner_id !== ownerId) {
          throw conflict('host receipt does not match the current owner');
        }
        if (sessionId !== state.sessionId) {
          throw conflict('host receipt does not match the trusted host session');
        }
        if (t >= state.startDeadline) throw conflict('host start receipt has expired');
        if (
          row.code_expires_at === null ||
          row.code_expires_at === undefined ||
          Number(row.code_expires_at) !== state.startDeadline
        ) {
          throw conflict('start consent has changed');
        }
        const startPerms = parseStoredPermissions(state.startPermissions);
        const currentPerms = parseStoredPermissions(row.permissions);
        if (
          !permissionsEqual(receiptPerms, startPerms) ||
          !permissionsEqual(receiptPerms, currentPerms)
        ) {
          throw conflict('host permissions do not match current consent');
        }

        if (outcome === 'connected') {
          if (
            typeof isStaffEligible === 'function' &&
            resolveEligibility(ownerId) !== ELIGIBLE
          ) {
            throw conflict('host session owner is not currently eligible');
          }
          setHostState(state, 'connected', t);
          saveState(row.id, state, t);
          recordAudit('host_connected', row.id, Number(row.version), 'host', t);
        } else {
          setHostState(state, 'failed', t);
          saveState(row.id, state, t);
          recordAudit('host_failed', row.id, Number(row.version), 'host', t);
        }
        return rowToTicket(loadTicketById(row.id), t);
      }

      // Stop evidence belongs to the original trusted session and must still
      // be accepted after revoke, handoff, consent change, deadline expiry or
      // terminal transitions. It is also accepted while a start is pending.
      if (
        state.hostState !== 'starting' &&
        state.hostState !== 'connected' &&
        state.hostState !== 'stopping' &&
        state.hostState !== 'failed'
      ) {
        throw conflict('host session is not running or stopping');
      }
      if (
        state.startVersion === null ||
        state.startOwnerId === null ||
        state.startDeadline === null ||
        state.startPermissions === null ||
        state.sessionId === null
      ) {
        throw conflict('ticket has no trusted host session');
      }
      if (version !== state.startVersion) {
        throw conflict('stop receipt does not match the original session version');
      }
      if (ownerId !== state.startOwnerId) {
        throw conflict('stop receipt does not match the original session owner');
      }
      if (
        !permissionsEqual(receiptPerms, parseStoredPermissions(state.startPermissions))
      ) {
        throw conflict('stop receipt does not match the original session permissions');
      }
      if (sessionId !== state.sessionId) {
        throw conflict('stop receipt does not match the trusted host session');
      }
      // A consumed grant bound to this exact start cannot be reused after the
      // host proves the session stopped. Only invalidate the old binding: a
      // fresh grant reissued while stopping has a newer ticket version and is
      // preserved for the current owner.
      const consumedConsent =
        requireConsentVersion &&
        row.state === 'active' &&
        state.consentState === 'granted' &&
        state.startVersion !== null &&
        state.startOwnerId !== null &&
        state.startDeadline !== null &&
        state.startPermissions !== null &&
        state.requestVersion !== null &&
        state.requestOwnerId !== null &&
        state.requestDeadline !== null &&
        state.requestPermissions !== null &&
        state.requestOwnerId === state.startOwnerId &&
        state.requestDeadline === state.startDeadline &&
        state.requestVersion + 1 === state.startVersion &&
        Number(row.version) === state.startVersion &&
        row.owner_id === state.startOwnerId &&
        typeof row.code === 'string' &&
        row.code.length > 0 &&
        row.code_expires_at !== null &&
        row.code_expires_at !== undefined &&
        Number(row.code_expires_at) === state.startDeadline &&
        permissionsEqual(
          parseStoredPermissions(state.requestPermissions),
          parseStoredPermissions(state.startPermissions)
        );
      setHostState(state, 'stopped', t);
      if (consumedConsent) {
        state.consentState = 'expired';
        clearRequest(state);
      }
      saveState(row.id, state, t);
      // A stopped session ends any active host work and lets the owner start
      // again once the ticket returns to assigned. No version bump: host
      // lifecycle evidence never changes ticket version.
      if (row.state === 'active') {
        if (consumedConsent) {
          db.prepare(
            `UPDATE support_tickets
                SET state = 'assigned', permissions = ?, code = NULL, code_expires_at = NULL
              WHERE site = ? AND id = ? AND state = 'active'`
          ).run(zeroPermissionsJson(), site, row.id);
        } else {
          db.prepare(
            "UPDATE support_tickets SET state = 'assigned' WHERE site = ? AND id = ? AND state = 'active'"
          ).run(site, row.id);
        }
      } else if (
        row.state === 'cancelled' ||
        row.state === 'closed' ||
        row.state === 'expired'
      ) {
        // Terminal retention starts from the proven stop, not the terminal
        // transition that happened while the session was still running.
        db.prepare(
          'UPDATE support_tickets SET terminal_at = ? WHERE site = ? AND id = ?'
        ).run(t, site, row.id);
      }
      recordAudit('host_stopped', row.id, Number(row.version), 'host', t);
      return rowToTicket(loadTicketById(row.id), t);
    });
  }

  // ---- public synchronous API ---------------------------------------------

  function customer(body) {
    ensureOpen();
    withTx(() => {
      maintain(clock());
    });
    const result = withTx(() => {
      const t = clock();
      const input = requireBodyObject(body);
      switch (input.action) {
        case 'create': {
          const ticket = createTicket(input, t);
          return ticket === INVALID_INVITATION ? INVALID_INVITATION : { ticket };
        }
        case 'status':
          return { ticket: statusTicket(input, t) };
        case 'cancel':
          return { ticket: cancelTicket(input, t) };
        case 'issue':
          return { ticket: issuePermissions(input, t) };
        case 'revoke':
          return { ticket: revokePermissions(input, t) };
        default:
          throw invalid('unknown support action');
      }
    });
    if (result === INVALID_INVITATION) {
      throw invalid('agentCode is not an active invitation');
    }
    return result;
  }

  function advisor(actor, body) {
    ensureOpen();
    // Maintenance and the actual staff operation are separate transactions
    // with independent eligibility caches: the operation always freshly checks
    // the caller after maintenance commits.
    withTx(() => {
      maintain(clock());
    });
    return withTx(() => {
      const t = clock();
      const member = validateActor(actor);
      // With a live checker installed, the caller must be positively
      // eligible inside this operation transaction, independently of the
      // maintenance verdict; ineligible or unknown callers cannot list,
      // invite, claim, or act on stale ownership. Legacy stores without a
      // checker keep their existing behavior.
      if (typeof isStaffEligible === 'function') {
        const verdict = resolveEligibility(member.id);
        if (verdict === INELIGIBLE) {
          throw fail(403, 'forbidden', 'staff member is not eligible');
        }
        if (verdict !== ELIGIBLE) {
          throw conflict('staff eligibility is unavailable');
        }
      }
      const input = requireBodyObject(body);
      const action = input.action;
      if (
        action === 'list' ||
        action === 'invite' ||
        action === 'claim' ||
        action === 'start' ||
        action === 'handoff' ||
        action === 'close'
      ) {
        rememberMember(member, t);
        if (action === 'list') {
          const items = listTickets(member, t);
          if (!Object.hasOwn(input, 'invitationId') || input.invitationId === undefined) {
            return { items };
          }
          const invitationId = validateInvitationId(input.invitationId);
          return {
            items,
            invitationActive: invitationIsActive(member, invitationId, t)
          };
        }
        if (action === 'invite') return invite(member, t);
        return { ticket: transition(member, input, t) };
      }
      throw invalid('unknown support action');
    });
  }

  function audit(ticketId) {
    ensureOpen();
    if (
      typeof ticketId !== 'string' ||
      ticketId.length === 0 ||
      ticketId.length > MAX_ID_LENGTH
    ) {
      throw invalid('invalid ticket id');
    }
    return db
      .prepare(
        `SELECT action, version, actor, at
           FROM support_ticket_audit
          WHERE site = ? AND ticket_id = ?
          ORDER BY id ASC`
      )
      .all(site, ticketId)
      .map((row) => ({
        action: row.action,
        version: Number(row.version),
        actor: row.actor,
        at: Number(row.at)
      }));
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  // Run maintenance at startup as well as before each public operation so a
  // member removed while the store was closed is offboarded even if their
  // eligibility is restored before any ticket request arrives. Unknown or
  // unavailable eligibility and legacy stores without a checker are preserved.
  withTx(() => {
    const stamp = clock();
    if (seedMembers.length > 0) {
      const insert = db.prepare(
        'INSERT OR IGNORE INTO support_members (site, id, first_seen_at) VALUES (?, ?, ?)'
      );
      for (const id of seedMembers) insert.run(site, id, stamp);
    }
    maintain(stamp);
  });

  return {
    customer,
    advisor,
    confirmHost,
    hostIntent,
    confirmedSession,
    audit,
    close,
    hostStartAvailable: !workflowOnly
  };
}
