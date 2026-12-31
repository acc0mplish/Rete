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

const LIVE_STATES_SQL = "('waiting','assigned','active')";
const TERMINAL_STATES_SQL = "('cancelled','closed','expired')";

const KEY_DOMAIN = 'rete.support.key.v1:';
const REQUEST_DOMAIN = 'rete.support.create.v1:';

const SCHEMA_SQL = `
CREATE TABLE IF NOT EXISTS support_tickets (
  id TEXT PRIMARY KEY,
  site TEXT NOT NULL,
  key_hash TEXT NOT NULL UNIQUE,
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
  // When the host supplies a current members list, that list is the only
  // source of truth for handoff targets; persisted or previously-seen staff
  // must never authorize a handoff.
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
      result = fn();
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

  // ---- maintenance (runs inside the caller's transaction) -----------------

  function expireDue(t) {
    db.prepare(
      `UPDATE support_tickets
          SET state = 'expired', permissions = ?, code = NULL, code_expires_at = NULL,
              version = version + 1, terminal_at = ?
        WHERE site = ? AND state IN ${LIVE_STATES_SQL} AND expires_at <= ?`
    ).run(zeroPermissionsJson(), t, site, t);
  }

  function purgeTerminal(t) {
    db.prepare(
      `DELETE FROM support_tickets
        WHERE site = ? AND state IN ${TERMINAL_STATES_SQL}
          AND terminal_at IS NOT NULL AND terminal_at <= ?`
    ).run(site, t - TERMINAL_RETENTION_MS);
  }

  function purgeInvitations(t) {
    db.prepare('DELETE FROM support_invitations WHERE site = ? AND expires_at <= ?').run(site, t);
  }

  function maintain(t) {
    expireDue(t);
    purgeTerminal(t);
    purgeInvitations(t);
  }

  // ---- row helpers ---------------------------------------------------------

  function rowToTicket(row) {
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
      permissions: parseStoredPermissions(row.permissions)
    };
  }

  // Owners see the full staff record; everybody else (including the queue
  // before a claim, and a previous owner right after a handoff) only sees
  // queue metadata without PII, support code or consent flags.
  function staffView(actor, row) {
    const ticket = rowToTicket(row);
    if (row.owner_id !== null && row.owner_id !== undefined && row.owner_id === actor.id) {
      return { ...ticket, name: row.name, note: row.note };
    }
    return {
      ...ticket,
      code: null,
      codeExpiresAt: null,
      permissions: zeroPermissions(),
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
    db.prepare(
      `DELETE FROM support_tickets
        WHERE id IN (
          SELECT id FROM support_tickets
           WHERE site = ? AND state IN ${TERMINAL_STATES_SQL}
           ORDER BY COALESCE(terminal_at, created_at) ASC, id ASC
           LIMIT ?
        )`
    ).run(site, excess);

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
      return rowToTicket(existing);
    }

    let invitation = null;
    if (payload.agentCode !== '') {
      invitation = db
        .prepare('SELECT * FROM support_invitations WHERE site = ? AND code = ? AND expires_at > ?')
        .get(site, payload.agentCode, t);
      if (!invitation) throw invalid('agentCode is not an active invitation');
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

    return rowToTicket(loadTicketById(id));
  }

  function statusTicket(body) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    return rowToTicket(row);
  }

  function cancelTicket(body, t) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    if (row.state === 'cancelled') return rowToTicket(row);
    if (row.state === 'closed' || row.state === 'expired') {
      throw conflict('ticket is already finished');
    }
    db.prepare(
      `UPDATE support_tickets
          SET state = 'cancelled', permissions = ?, code = NULL, code_expires_at = NULL,
              version = version + 1, terminal_at = ?
        WHERE site = ? AND id = ? AND state IN ${LIVE_STATES_SQL}`
    ).run(zeroPermissionsJson(), t, site, row.id);
    return rowToTicket(loadTicketById(row.id));
  }

  function issuePermissions(body, t) {
    const key = validateKey(body.key);
    const row = loadTicketByKeyHash(hashTicketKey(key));
    if (!row) throw missing('ticket not found');
    const next = validatePermissionsInput(body.permissions);

    if (row.state === 'cancelled' || row.state === 'closed' || row.state === 'expired') {
      throw conflict('ticket is not accepting permissions');
    }

    // Every explicit issue rotates to a fresh eight-digit code valid for five
    // minutes and advances the version, even when the consent set is
    // unchanged or all false and even before the ticket is claimed. An active
    // session drops back to 'assigned' so the owner must start again with the
    // new consent set and code.
    const code = issueSupportCode(row.code);
    const state = row.state === 'active' ? 'assigned' : row.state;
    db.prepare(
      `UPDATE support_tickets
          SET state = ?, permissions = ?, code = ?, code_expires_at = ?,
              version = version + 1
        WHERE site = ? AND id = ?`
    ).run(state, JSON.stringify(next), code, t + CODE_TTL_MS, site, row.id);
    return rowToTicket(loadTicketById(row.id));
  }

  // ---- staff operations ----------------------------------------------------

  function listTickets(actor) {
    const rows = db
      .prepare('SELECT * FROM support_tickets WHERE site = ? ORDER BY created_at ASC, id ASC')
      .all(site);
    return rows.map((row) => staffView(actor, row));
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
    const expiresAt = t + INVITATION_TTL_MS;
    db.prepare(
      'INSERT INTO support_invitations (site, code, adviser_id, created_at, expires_at) VALUES (?, ?, ?, ?, ?)'
    ).run(site, agentCode, actor.id, t, expiresAt);
    return { agentCode, expiresAt };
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
      // Claiming never issues a code: any code and consent set the customer
      // already issued before the claim are preserved as-is.
      db.prepare(
        `UPDATE support_tickets
            SET state = 'assigned', owner_id = ?, version = version + 1
          WHERE site = ? AND id = ?`
      ).run(actor.id, site, id);
      return staffView(actor, loadTicketById(id));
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
      db.prepare(
        "UPDATE support_tickets SET state = 'active', version = version + 1 WHERE site = ? AND id = ?"
      ).run(site, id);
      return staffView(actor, loadTicketById(id));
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
      if (!isScopedMember(to)) throw missing('handoff target is not a configured site member');

      // Reset to assigned for the new owner: handoff clears the support code
      // and its expiry and wipes consent. It never issues a code; the customer
      // must explicitly issue fresh consent before the new owner can start.
      db.prepare(
        `UPDATE support_tickets
            SET state = 'assigned', owner_id = ?, code = NULL, code_expires_at = NULL,
                permissions = ?, version = version + 1
          WHERE site = ? AND id = ?`
      ).run(to, zeroPermissionsJson(), site, id);
      return staffView(actor, loadTicketById(id));
    }

    if (action === 'close') {
      if (row.state !== 'assigned' && row.state !== 'active') {
        throw conflict('ticket cannot be closed');
      }
      if (row.owner_id !== actor.id) throw missing('ticket is not owned by this adviser');
      if (row.version !== version) throw conflict('ticket version mismatch');
      db.prepare(
        `UPDATE support_tickets
            SET state = 'closed', permissions = ?, code = NULL, code_expires_at = NULL,
                version = version + 1, terminal_at = ?
          WHERE site = ? AND id = ?`
      ).run(zeroPermissionsJson(), t, site, id);
      return staffView(actor, loadTicketById(id));
    }

    throw invalid('unknown support action');
  }

  // ---- public synchronous API ---------------------------------------------

  function customer(body) {
    ensureOpen();
    return withTx(() => {
      const t = clock();
      maintain(t);
      const input = requireBodyObject(body);
      switch (input.action) {
        case 'create':
          return { ticket: createTicket(input, t) };
        case 'status':
          return { ticket: statusTicket(input) };
        case 'cancel':
          return { ticket: cancelTicket(input, t) };
        case 'issue':
          return { ticket: issuePermissions(input, t) };
        default:
          throw invalid('unknown support action');
      }
    });
  }

  function advisor(actor, body) {
    ensureOpen();
    return withTx(() => {
      const t = clock();
      maintain(t);
      const member = validateActor(actor);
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
        if (action === 'list') return { items: listTickets(member) };
        if (action === 'invite') return invite(member, t);
        return { ticket: transition(member, input, t) };
      }
      throw invalid('unknown support action');
    });
  }

  function close() {
    if (closed) return;
    closed = true;
    db.close();
  }

  if (seedMembers.length > 0) {
    withTx(() => {
      const stamp = clock();
      const insert = db.prepare(
        'INSERT OR IGNORE INTO support_members (site, id, first_seen_at) VALUES (?, ?, ?)'
      );
      for (const id of seedMembers) insert.run(site, id, stamp);
    });
  }

  return { customer, advisor, close };
}
