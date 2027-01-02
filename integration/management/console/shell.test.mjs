import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestError } from '../server/http.mjs';
import { shell } from './shell.mjs';
import { pendingConnections } from './connections.mjs';

const START = 1_800_000_000_000;
const ENV_KEYS = [
  'RETE_CONSOLE_APP_URL',
  'RETE_CONSOLE_WEB_URL',
  'RETE_CONSOLE_SUPPORT_URL',
  'RETE_CONSOLE_CUSTOMER_URL',
];
const ORG_A = Object.freeze({ id: 'org-a', label: 'Org A' });
const ORG_B = Object.freeze({ id: 'org-b', label: 'Org B' });
const ADMIN = Object.freeze({
  id: 'admin-a', label: 'Admin A', role: 'admin', issuer: 'issuer-a', subject: 'subject-admin-a',
});
const VIEWER = Object.freeze({
  id: 'viewer-a', label: 'Viewer A', role: 'viewer', issuer: 'issuer-a', subject: 'subject-viewer-a',
});
const OTHER_VIEWER = Object.freeze({
  id: 'viewer-b', label: 'Viewer B', role: 'viewer', issuer: 'issuer-a', subject: 'subject-viewer-b',
});

function actorKeyFor(member) {
  return createHash('sha256')
    .update(JSON.stringify([member.id, member.issuer, member.subject]))
    .digest('hex');
}

const ADMIN_KEY = actorKeyFor(ADMIN);
const VIEWER_KEY = actorKeyFor(VIEWER);
const OTHER_VIEWER_KEY = actorKeyFor(OTHER_VIEWER);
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

const AUDIT_SCHEMA = `
CREATE TABLE IF NOT EXISTS console_audit (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  org TEXT NOT NULL,
  actor TEXT NOT NULL,
  at INTEGER NOT NULL,
  event TEXT NOT NULL,
  target TEXT NOT NULL,
  summary TEXT NOT NULL
);
`;

function isolateEnv(t) {
  const previous = new Map(ENV_KEYS.map(key => [key, process.env[key]]));
  for (const key of ENV_KEYS) delete process.env[key];
  t.after(() => {
    for (const key of ENV_KEYS) {
      if (previous.get(key) === undefined) delete process.env[key];
      else process.env[key] = previous.get(key);
    }
  });
}

function makeStore(t, schema = AUDIT_SCHEMA) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-console-shell-'));
  const filename = join(directory, 'console.sqlite');
  let current = null;
  const open = () => {
    const db = new DatabaseSync(filename);
    db.exec(schema);
    current = db;
    return db;
  };
  open();
  t.after(() => {
    try { current?.close(); } catch {}
    rmSync(directory, { recursive: true, force: true });
  });
  return {
    filename,
    open,
    reopen() {
      try { current?.close(); } catch {}
      return open();
    },
    get db() {
      return current;
    },
  };
}

function ctxFor(options) {
  const {
    db,
    member,
    actorKey,
    org = ORG_A,
    members = [ADMIN, VIEWER, OTHER_VIEWER],
    auditLog = [],
    auditRows = true,
    now = START,
    admin = member?.role === 'admin',
    approval,
  } = options;
  const audit = (event, target, summary) => {
    auditLog.push({ event, target, summary });
    if (auditRows) {
      db.prepare(
        `INSERT INTO console_audit
         (org, actor, at, event, target, summary)
         VALUES (?, ?, ?, ?, ?, ?)`,
      ).run(org.id, actorKey, now, event, target, summary);
    }
  };
  const ctx = {
    db,
    member,
    actorKey,
    session: { memberId: member?.id, token: 'session-token-secret' },
    registry: {},
    config: { organization: org, members },
    sessionRevision: 'revision-1',
    now,
    admin,
    audit,
    requireAdmin() {
      if (!admin) throw new RequestError(403, 'forbidden');
    },
  };
  if (approval !== undefined) ctx.approval = approval;
  return ctx;
}

function seedAudit(db, { org, actor, event, target, summary, at }) {
  const inserted = db.prepare(
    `INSERT INTO console_audit
     (org, actor, at, event, target, summary)
     VALUES (?, ?, ?, ?, ?, ?)`,
  ).run(org, actor, at, event, target, summary);
  return String(inserted.lastInsertRowid);
}

function throwsRequest(fn, status, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof RequestError, `expected RequestError, got ${error}`);
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

const CONNECTION_DEVICE_ID = 'device-1';
const CONNECTION_BINDING = 'binding-1';
const CONNECTION_ATTEMPT_ID = '11111111-1111-4111-8111-111111111111';
const CONNECTION_SESSION_HASH = createHash('sha256')
  .update('revision-1', 'utf8')
  .digest('hex');

function initializeConnectionSchema(db) {
  const ctx = ctxFor({ db, member: ADMIN, actorKey: ADMIN_KEY });
  assert.equal(pendingConnections(ctx).length, 0);
}

function stubConsoleDevice(ctx, overrides = {}) {
  const record = {
    id: CONNECTION_DEVICE_ID,
    site: 'site-1',
    binding: CONNECTION_BINDING,
    generation: 1,
    sequence: 0,
    hasReport: true,
    suspended: false,
    ...overrides,
  };
  ctx.registry.consoleDevice = (member, id) => {
    assert.equal(member, ctx.member);
    return id === record.id ? record : undefined;
  };
  return record;
}

function insertConnectionRequest(db, options) {
  const {
    requestId,
    state = 'pending',
    consentState = 'none',
    approvalState = 'pending',
    operatorKey = VIEWER_KEY,
    mode = 'desktop',
    client = 'app',
    attemptId = CONNECTION_ATTEMPT_ID,
    sessionRevisionHash = CONNECTION_SESSION_HASH,
    issuedAt,
    expiresAt,
    updatedAt = issuedAt,
  } = options;
  db.prepare(`
    INSERT INTO console_connection_request
      (organization_id, request_id, device_id, binding, generation, mode, client,
       attempt_id, operator_key, session_revision_hash, state, consent_state,
       approval_state, approver_key, issued_at, expires_at, updated_at, consent_at,
       consent_sequence, consent_policy_version, consent_binding, consent_generation,
       approval_at, opened_at, opened_by_key, ended_at, reason)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, NULL,
      ?, ?, ?, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL)
  `).run(
    ORG_A.id, requestId, CONNECTION_DEVICE_ID, CONNECTION_BINDING, 1, mode, client,
    attemptId, operatorKey, sessionRevisionHash, state, consentState, approvalState,
    issuedAt, expiresAt, updatedAt,
  );
  return requestId;
}

function paginationRow(requestId, canDecide) {
  return { requestId, canDecide };
}

function watchDecisionHistoryReads(db) {
  const hadOwnPrepare = Object.hasOwn(db, 'prepare');
  const originalPrepare = db.prepare;
  const violations = [];
  let requestQueries = 0;
  const normalized = sql => String(sql).replace(/\s+/g, ' ').toLowerCase();
  const isHistorySql = sql => {
    const text = normalized(sql);
    if (!text.includes('console_connection_request')) return false;
    return /\b(?:state|approval_state)\s*(?:=|<>|!=|in)\s*\(?\s*['"](?:approved|opened|revoked|expired|rejected|cancelled)['"]/.test(text)
      || /\b(?:state|approval_state)\s*(?:<>|!=|not\s+in)\b/.test(text)
      || /\b(?:state|approval_state)\s+is\s+not\s+['"]pending['"]/.test(text);
  };
  const isHistoryRow = row => {
    if (!row || typeof row !== 'object') return false;
    const state = row.state ?? row.request_state;
    const approvalState = row.approval_state ?? row.approvalState;
    return (state !== undefined && state !== 'pending')
      || (approvalState !== undefined && approvalState !== 'pending');
  };
  const record = (sql, reason, row) => {
    violations.push({ sql: normalized(sql), reason, row });
  };
  const inspectRows = (sql, value) => {
    if (value === undefined || value === null) return;
    const rows = Array.isArray(value) ? value : [value];
    for (const row of rows) {
      if (isHistoryRow(row)) record(sql, 'history-row', row);
    }
  };

  db.prepare = function prepare(sql) {
    const statement = originalPrepare.call(this, sql);
    const text = String(sql);
    const recordSql = () => {
      if (normalized(text).includes('console_connection_request')) requestQueries += 1;
      if (isHistorySql(text)) record(text, 'history-sql');
    };
    return new Proxy(statement, {
      get(target, property) {
        if (property === 'all') {
          return (...args) => {
            recordSql();
            const rows = target.all(...args);
            inspectRows(text, rows);
            return rows;
          };
        }
        if (property === 'get') {
          return (...args) => {
            recordSql();
            const row = target.get(...args);
            inspectRows(text, row);
            return row;
          };
        }
        if (property === 'iterate') {
          return (...args) => {
            recordSql();
            const iterator = target.iterate(...args);
            return (function* () {
              for (const row of iterator) {
                inspectRows(text, row);
                yield row;
              }
            })();
          };
        }
        if (property === 'run') {
          return (...args) => {
            recordSql();
            return target.run(...args);
          };
        }
        if (property === Symbol.iterator) {
          return () => {
            recordSql();
            const iterator = target.iterate();
            return (function* () {
              for (const row of iterator) {
                inspectRows(text, row);
                yield row;
              }
            })();
          };
        }
        const value = Reflect.get(target, property, target);
        return typeof value === 'function' ? value.bind(target) : value;
      },
    });
  };

  return {
    violations,
    get requestQueries() {
      return requestQueries;
    },
    restore() {
      if (hadOwnPrepare) db.prepare = originalPrepare;
      else delete db.prepare;
    },
  };
}

test('shell.read returns defaults, organization and empty notifications', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const state = shell(ctx, 'shell.read', {});
  assert.deepEqual(state, {
    organization: { id: 'org-a', label: 'Org A' },
    destinations: {},
    notifications: [],
    unread: 0,
    badges: { notifications: 0 },
    settings: { ...DEFAULT_SETTINGS },
    revision: 1,
  });
});

test('settings persist per organization and actor across reopen, with stale revisions rejected', t => {
  isolateEnv(t);
  const store = makeStore(t);
  let ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  let saved = shell(ctx, 'shell.save', {
    revision: 1,
    settings: { theme: 'dark', preset: 'mono', idleMinutes: 30 },
  });
  assert.equal(saved.revision, 2);
  assert.equal(saved.settings.theme, 'dark');
  assert.equal(saved.settings.preset, 'mono');
  assert.equal(saved.settings.idleMinutes, 30);
  assert.equal(saved.settings.language, 'system');

  throwsRequest(
    () => shell(ctx, 'shell.save', { revision: 1, settings: { theme: 'light' } }),
    409, 'stale-revision',
  );

  const row = store.db.prepare(
    `SELECT organization_id, actor_key, settings, revision FROM console_shell_settings`,
  ).get();
  assert.equal(row.organization_id, 'org-a');
  assert.equal(row.actor_key, ADMIN_KEY);
  assert.equal('member_id' in row, false);
  assert.equal(row.revision, 2);
  const stored = JSON.parse(row.settings);
  assert.deepEqual(stored, { ...DEFAULT_SETTINGS, theme: 'dark', preset: 'mono', idleMinutes: 30 });
  assert.equal(JSON.stringify(row).includes('session-token-secret'), false);
  const columns = store.db.prepare('PRAGMA table_info(console_shell_settings)').all()
    .map(column => column.name);
  assert.equal(columns.some(name => /session/i.test(name)), false);

  const otherMember = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  assert.equal(shell(otherMember, 'shell.read', {}).revision, 1);
  assert.deepEqual(shell(otherMember, 'shell.read', {}).settings, { ...DEFAULT_SETTINGS });

  const reopened = store.reopen();
  ctx = ctxFor({ db: reopened, member: ADMIN, actorKey: ADMIN_KEY });
  const persisted = shell(ctx, 'shell.read', {});
  assert.equal(persisted.revision, 2);
  assert.equal(persisted.settings.theme, 'dark');
  assert.equal(persisted.settings.preset, 'mono');
  assert.equal(persisted.settings.idleMinutes, 30);

  const otherOrg = ctxFor({ db: reopened, member: ADMIN, actorKey: ADMIN_KEY, org: ORG_B });
  assert.equal(shell(otherOrg, 'shell.read', {}).revision, 1);
  assert.deepEqual(shell(otherOrg, 'shell.read', {}).settings, { ...DEFAULT_SETTINGS });

  const next = shell(ctx, 'shell.save', { revision: 2, settings: { density: 'compact' } });
  assert.equal(next.revision, 3);
  assert.equal(next.settings.density, 'compact');
  assert.equal(next.settings.theme, 'dark');
});

test('preset royal-blue round-trips and legacy amber and royal are never remapped', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const auditLog = [];
  const adminCtx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });

  const saved = shell(adminCtx, 'shell.save', {
    revision: 1,
    settings: { preset: 'royal-blue' },
  });
  assert.equal(saved.revision, 2);
  assert.equal(saved.settings.preset, 'royal-blue');
  assert.equal(saved.settings.theme, 'system');
  assert.deepEqual(auditLog.map(entry => entry.event), ['shell.settings.save']);

  const stored = store.db.prepare(
    'SELECT settings FROM console_shell_settings WHERE organization_id = ? AND actor_key = ?',
  ).get(ORG_A.id, ADMIN_KEY);
  assert.deepEqual(JSON.parse(stored.settings), { ...DEFAULT_SETTINGS, preset: 'royal-blue' });

  const reread = shell(adminCtx, 'shell.read', {});
  assert.equal(reread.revision, 2);
  assert.equal(reread.settings.preset, 'royal-blue');

  const unrelated = shell(adminCtx, 'shell.save', { revision: 2, settings: { theme: 'dark' } });
  assert.equal(unrelated.revision, 3);
  assert.equal(unrelated.settings.preset, 'royal-blue');

  const reopened = store.reopen();
  const reopenedAdmin = ctxFor({ db: reopened, member: ADMIN, actorKey: ADMIN_KEY });
  const persisted = shell(reopenedAdmin, 'shell.read', {});
  assert.equal(persisted.revision, 3);
  assert.equal(persisted.settings.preset, 'royal-blue');
  assert.equal(persisted.settings.theme, 'dark');

  const viewerCtx = ctxFor({ db: reopened, member: VIEWER, actorKey: VIEWER_KEY });
  assert.equal(shell(viewerCtx, 'shell.read', {}).settings.preset, 'classic');
  const viewerRoyal = shell(viewerCtx, 'shell.save', {
    revision: 1, settings: { preset: 'royal' },
  });
  assert.equal(viewerRoyal.settings.preset, 'royal');
  const viewerAmber = shell(viewerCtx, 'shell.save', {
    revision: 2, settings: { preset: 'amber' },
  });
  assert.equal(viewerAmber.settings.preset, 'amber');
  assert.equal(shell(viewerCtx, 'shell.read', {}).settings.preset, 'amber');

  const otherOrg = ctxFor({ db: reopened, member: ADMIN, actorKey: ADMIN_KEY, org: ORG_B });
  assert.equal(shell(otherOrg, 'shell.read', {}).settings.preset, 'classic');
  assert.equal(shell(reopenedAdmin, 'shell.read', {}).settings.preset, 'royal-blue');

  reopened.prepare(
    `INSERT INTO console_shell_settings
     (organization_id, actor_key, settings, revision, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run(
    ORG_A.id, OTHER_VIEWER_KEY,
    JSON.stringify({ ...DEFAULT_SETTINGS, preset: 'amber' }), 4, START,
  );
  const legacyCtx = ctxFor({ db: reopened, member: OTHER_VIEWER, actorKey: OTHER_VIEWER_KEY });
  const legacy = shell(legacyCtx, 'shell.read', {});
  assert.equal(legacy.revision, 4);
  assert.equal(legacy.settings.preset, 'amber');
  const legacySaved = shell(legacyCtx, 'shell.save', {
    revision: 4, settings: { preset: 'amber' },
  });
  assert.equal(legacySaved.revision, 5);
  assert.equal(legacySaved.settings.preset, 'amber');
  const legacyRoyal = shell(legacyCtx, 'shell.save', {
    revision: 5, settings: { preset: 'royal' },
  });
  assert.equal(legacyRoyal.settings.preset, 'royal');
  assert.equal(shell(reopenedAdmin, 'shell.read', {}).settings.preset, 'royal-blue');
});

test('preset reset returns to classic and unknown preset ids are rejected without side effects', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const auditLog = [];
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });

  const saved = shell(ctx, 'shell.save', {
    revision: 1,
    settings: { preset: 'royal-blue' },
  });
  assert.equal(saved.settings.preset, 'royal-blue');
  for (const preset of ['royalBlue', 'neon', 'purple', 'violet', 'default', '', 'CLASSIC', 'royal-blue ']) {
    throwsRequest(
      () => shell(ctx, 'shell.save', { revision: saved.revision, settings: { preset } }),
      400, 'invalid-payload',
    );
  }
  const unchanged = shell(ctx, 'shell.read', {});
  assert.equal(unchanged.revision, saved.revision);
  assert.equal(unchanged.settings.preset, 'royal-blue');
  assert.deepEqual(auditLog.map(entry => entry.event), ['shell.settings.save']);

  const reset = shell(ctx, 'shell.save', {
    revision: saved.revision,
    settings: { ...DEFAULT_SETTINGS },
  });
  assert.equal(reset.revision, saved.revision + 1);
  assert.deepEqual(reset.settings, { ...DEFAULT_SETTINGS });
  assert.equal(reset.settings.preset, 'classic');
  assert.deepEqual(
    auditLog.map(entry => entry.event),
    ['shell.settings.save', 'shell.settings.reset'],
  );
  const after = shell(ctx, 'shell.read', {});
  assert.equal(after.revision, reset.revision);
  assert.deepEqual(after.settings, { ...DEFAULT_SETTINGS });
});

test('invalid payloads and unknown actions are rejected without side effects', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const auditLog = [];
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });

  for (const payload of [null, [], 'shell', { extra: true }]) {
    throwsRequest(() => shell(ctx, 'shell.read', payload), 400, 'invalid-payload');
  }
  for (const payload of [
    null, {}, { id: '' }, { id: 42 }, { id: 'bad id' }, { id: 'bad/id' },
    { id: '1', extra: true }, { id: 'a'.repeat(129) },
  ]) {
    throwsRequest(() => shell(ctx, 'shell.ack', payload), 400, 'invalid-payload');
  }
  for (const payload of [
    null, {}, { revision: 1 }, { settings: { theme: 'dark' } },
    { revision: '1', settings: { theme: 'dark' } },
    { revision: -1, settings: { theme: 'dark' } },
    { revision: 1.5, settings: { theme: 'dark' } },
    { revision: Number.MAX_SAFE_INTEGER + 1, settings: { theme: 'dark' } },
    { revision: 1, settings: null }, { revision: 1, settings: [] }, { revision: 1, settings: {} },
    { revision: 1, settings: { theme: 'neon' } },
    { revision: 1, settings: { language: 'fr' } },
    { revision: 1, settings: { preset: 'other' } },
    { revision: 1, settings: { surface: 'flat' } },
    { revision: 1, settings: { font: 'serif' } },
    { revision: 1, settings: { density: 'wide' } },
    { revision: 1, settings: { radius: 'sharp' } },
    { revision: 1, settings: { motion: 'none' } },
    { revision: 1, settings: { idleMinutes: 1 } },
    { revision: 1, settings: { idleMinutes: '5' } },
    { revision: 1, settings: { idleMinutes: 3.5 } },
    { revision: 1, settings: { theme: 'dark', unknown: 'x' } },
    { revision: 1, settings: { theme: 'dark' }, reset: true },
  ]) {
    throwsRequest(() => shell(ctx, 'shell.save', payload), 400, 'invalid-payload');
  }

  throwsRequest(() => shell(ctx, 'shell.unknown', {}), 404, 'not-found');
  throwsRequest(() => shell(ctx, 'shell.ack', { id: '999' }), 404, 'not-found');
  assert.equal(auditLog.length, 0);
  const state = shell(ctx, 'shell.read', {});
  assert.equal(state.revision, 1);
  assert.deepEqual(state.settings, { ...DEFAULT_SETTINGS });
});

test('shell operations run inside the caller transaction without starting their own', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  store.db.exec('BEGIN IMMEDIATE');
  try {
    const initial = shell(ctx, 'shell.read', {});
    const saved = shell(ctx, 'shell.save', {
      revision: initial.revision,
      settings: { theme: 'dark' },
    });
    assert.equal(saved.revision, 2);
  } finally {
    store.db.exec('ROLLBACK');
  }
  const after = shell(ctx, 'shell.read', {});
  assert.equal(after.revision, 1);
  assert.equal(after.settings.theme, 'system');
});

test('destinations expose only configured safe https URLs', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });

  process.env.RETE_CONSOLE_APP_URL = 'https://app.rete.example/console?view=fleet';
  process.env.RETE_CONSOLE_WEB_URL = 'https://user:pass@web.rete.example/';
  process.env.RETE_CONSOLE_SUPPORT_URL = 'http://support.rete.example/';
  process.env.RETE_CONSOLE_CUSTOMER_URL = 'javascript:alert(1)';
  assert.deepEqual(shell(ctx, 'shell.read', {}).destinations, {
    app: 'https://app.rete.example/console?view=fleet',
  });

  process.env.RETE_CONSOLE_WEB_URL = 'https://web.rete.example/';
  process.env.RETE_CONSOLE_SUPPORT_URL = 'https://support.rete.example/path';
  process.env.RETE_CONSOLE_CUSTOMER_URL = 'https://customer.rete.example/';
  assert.deepEqual(shell(ctx, 'shell.read', {}).destinations, {
    app: 'https://app.rete.example/console?view=fleet',
    web: 'https://web.rete.example/',
    support: 'https://support.rete.example/path',
    customer: 'https://customer.rete.example/',
  });

  process.env.RETE_CONSOLE_APP_URL = 'https://@app.rete.example/';
  process.env.RETE_CONSOLE_WEB_URL = '//web.rete.example/';
  process.env.RETE_CONSOLE_SUPPORT_URL = 'https://support rete.example/';
  process.env.RETE_CONSOLE_CUSTOMER_URL = ' not a url ';
  assert.deepEqual(shell(ctx, 'shell.read', {}).destinations, {});
});

test('notifications are scoped to organization for admins and self for viewers, with ack persistence', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const r1 = seedAudit(store.db, {
    org: 'org-a', actor: ADMIN_KEY, event: 'shell.settings.save',
    target: 'secret-target-1', summary: 'private-summary-alpha', at: 100,
  });
  const r2 = seedAudit(store.db, {
    org: 'org-a', actor: VIEWER_KEY, event: 'jobs.completed',
    target: 'secret-target-2', summary: 'private-summary-beta', at: 200,
  });
  const r3 = seedAudit(store.db, {
    org: 'org-a', actor: OTHER_VIEWER_KEY, event: 'telemetry.refresh',
    target: 'secret-target-3', summary: 'private-summary-gamma', at: 300,
  });
  const r4 = seedAudit(store.db, {
    org: 'org-b', actor: VIEWER_KEY, event: 'jobs.completed',
    target: 'secret-target-4', summary: 'private-summary-delta', at: 400,
  });
  const r5 = seedAudit(store.db, {
    org: 'org-a', actor: ADMIN_KEY, event: 'unknown.event',
    target: 'secret-target-5', summary: 'private-summary-epsilon', at: 500,
  });

  const adminCtx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const adminState = shell(adminCtx, 'shell.read', {});
  assert.deepEqual(adminState.notifications.map(notice => notice.id), [r5, r3, r2, r1]);
  assert.deepEqual(adminState.notifications.map(notice => notice.title), [
    'Console activity', 'Telemetry updated', 'Job updated', 'Settings updated',
  ]);
  assert.deepEqual(adminState.notifications.map(notice => notice.at), [500, 300, 200, 100]);
  assert.equal(adminState.notifications.every(notice => notice.read === false), true);
  assert.equal(adminState.unread, 4);
  assert.deepEqual(adminState.badges, { notifications: 4 });

  const serialized = JSON.stringify(adminState);
  for (const forbidden of [
    'secret-target-1', 'secret-target-2', 'secret-target-3', 'secret-target-5',
    'private-summary-alpha', 'private-summary-beta', 'private-summary-gamma',
    'private-summary-epsilon', 'unknown.event',
  ]) {
    assert.equal(serialized.includes(forbidden), false, `leaked ${forbidden}`);
  }

  const viewerCtx = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const viewerState = shell(viewerCtx, 'shell.read', {});
  assert.deepEqual(viewerState.notifications, [
    { id: r2, title: 'Job updated', at: 200, read: false },
  ]);
  assert.equal(viewerState.unread, 1);

  const otherViewerState = shell(
    ctxFor({ db: store.db, member: OTHER_VIEWER, actorKey: OTHER_VIEWER_KEY }),
    'shell.read', {},
  );
  assert.deepEqual(otherViewerState.notifications.map(notice => notice.id), [r3]);

  const otherOrgState = shell(
    ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY, org: ORG_B }),
    'shell.read', {},
  );
  assert.deepEqual(otherOrgState.notifications.map(notice => notice.id), [r4]);

  throwsRequest(
    () => shell(viewerCtx, 'shell.ack', { id: r3 }),
    404, 'not-found',
  );
  throwsRequest(
    () => shell(viewerCtx, 'shell.ack', { id: r4 }),
    404, 'not-found',
  );

  const acked = shell(viewerCtx, 'shell.ack', { id: r2 });
  assert.equal(acked.notifications[0].read, true);
  assert.equal(acked.unread, 0);
  assert.deepEqual(acked.badges, { notifications: 0 });
  const again = shell(viewerCtx, 'shell.ack', { id: r2 });
  assert.equal(again.unread, 0);
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS count FROM console_shell_notice_ack').get().count,
    1,
  );

  const adminAfterViewerAck = shell(adminCtx, 'shell.read', {});
  assert.equal(adminAfterViewerAck.notifications.find(notice => notice.id === r2).read, false);
  assert.equal(adminAfterViewerAck.unread, 4);

  const adminAcked = shell(adminCtx, 'shell.ack', { id: r5 });
  assert.deepEqual(adminAcked.notifications.map(notice => notice.id), [r3, r2, r1, r5]);
  assert.deepEqual(adminAcked.notifications.map(notice => notice.read), [false, false, false, true]);
  assert.equal(adminAcked.unread, 3);
  assert.deepEqual(adminAcked.badges, { notifications: 3 });

  const reopened = store.reopen();
  const persisted = shell(
    ctxFor({ db: reopened, member: VIEWER, actorKey: VIEWER_KEY }),
    'shell.read', {},
  );
  assert.equal(persisted.notifications.length, 1);
  assert.equal(persisted.notifications[0].id, r2);
  assert.equal(persisted.notifications[0].read, true);
  assert.equal(persisted.unread, 0);
});

test('settings saves audit changes and resets without logging settings contents', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const auditLog = [];
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, auditLog });

  const first = shell(ctx, 'shell.save', {
    revision: 1,
    settings: { theme: 'dark', preset: 'royal', surface: 'glass', motion: 'reduced' },
  });
  assert.equal(first.revision, 2);
  assert.equal(auditLog.length, 1);
  assert.deepEqual(auditLog[0], {
    event: 'shell.settings.save',
    target: 'console-settings',
    summary: 'Console settings updated',
  });

  const reset = shell(ctx, 'shell.save', {
    revision: 2,
    settings: { theme: 'system', preset: 'classic', surface: 'solid', motion: 'system' },
  });
  assert.equal(reset.revision, 3);
  assert.deepEqual(reset.settings, { ...DEFAULT_SETTINGS });
  assert.equal(auditLog.length, 2);
  assert.deepEqual(auditLog[1], {
    event: 'shell.settings.reset',
    target: 'console-settings',
    summary: 'Console settings reset',
  });

  for (const entry of auditLog) {
    assert.deepEqual(Object.keys(entry).sort(), ['event', 'summary', 'target']);
    for (const value of Object.values(entry)) assert.equal(typeof value, 'string');
    const text = `${entry.event} ${entry.target} ${entry.summary}`;
    for (const content of ['dark', 'royal', 'glass', 'reduced', 'classic']) {
      assert.equal(text.includes(content), false, `audit leaked ${content}`);
    }
  }
  const rows = store.db.prepare(
    'SELECT actor, event, target, summary FROM console_audit ORDER BY id',
  ).all();
  assert.equal(rows.length, 2);
  assert.equal(rows[0].actor, ADMIN_KEY);
  assert.equal(rows[1].event, 'shell.settings.reset');
});

test('fresh membership and role decide access and require an explicit actorKey', t => {
  isolateEnv(t);
  const store = makeStore(t);
  seedAudit(store.db, {
    org: 'org-a', actor: ADMIN_KEY, event: 'jobs.completed',
    target: 't1', summary: 's1', at: 100,
  });
  const own = seedAudit(store.db, {
    org: 'org-a', actor: VIEWER_KEY, event: 'jobs.completed',
    target: 't2', summary: 's2', at: 200,
  });

  const ghostMember = { id: 'gone', label: 'Gone', role: 'admin' };
  const ghost = ctxFor({
    db: store.db,
    member: ghostMember,
    actorKey: actorKeyFor(ghostMember),
    members: [ADMIN, VIEWER],
  });
  throwsRequest(() => shell(ghost, 'shell.read', {}), 403, 'no-membership');

  const wrongIssuerMember = { ...ADMIN, issuer: 'other-issuer' };
  const wrongIssuer = ctxFor({
    db: store.db,
    member: wrongIssuerMember,
    actorKey: actorKeyFor(wrongIssuerMember),
  });
  throwsRequest(() => shell(wrongIssuer, 'shell.read', {}), 403, 'no-membership');

  const unauthenticated = ctxFor({
    db: store.db,
    member: null,
    actorKey: actorKeyFor({ id: 'anonymous' }),
    admin: false,
  });
  throwsRequest(() => shell(unauthenticated, 'shell.read', {}), 401, 'unauthenticated');

  const noActorKey = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  delete noActorKey.actorKey;
  throwsRequest(() => shell(noActorKey, 'shell.read', {}), 401, 'unauthenticated');

  const emptyActorKey = ctxFor({ db: store.db, member: VIEWER, actorKey: '' });
  throwsRequest(() => shell(emptyActorKey, 'shell.read', {}), 401, 'unauthenticated');

  const spoofedAdmin = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY, admin: true });
  const state = shell(spoofedAdmin, 'shell.read', {});
  assert.deepEqual(state.notifications.map(notice => notice.id), [own]);
  assert.equal(state.unread, 1);
});

test('console_audit column aliases are read without weakening scope', t => {
  isolateEnv(t);
  const schema = `
    CREATE TABLE console_audit (
      id INTEGER PRIMARY KEY,
      org TEXT NOT NULL,
      member TEXT NOT NULL,
      action TEXT NOT NULL,
      at INTEGER NOT NULL
    );
  `;
  const store = makeStore(t, schema);
  store.db.prepare(
    'INSERT INTO console_audit (id, org, member, action, at) VALUES (?, ?, ?, ?, ?)',
  ).run(1, 'org-a', ADMIN_KEY, 'jobs.completed', 1234);
  store.db.prepare(
    'INSERT INTO console_audit (id, org, member, action, at) VALUES (?, ?, ?, ?, ?)',
  ).run(2, 'org-a', VIEWER_KEY, 'telemetry.updated', 2345);

  const adminState = shell(
    ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY }),
    'shell.read', {},
  );
  assert.deepEqual(adminState.notifications, [
    { id: '2', title: 'Telemetry updated', at: 2345, read: false },
    { id: '1', title: 'Job updated', at: 1234, read: false },
  ]);
  assert.equal(adminState.unread, 2);

  const viewerCtx = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const viewerState = shell(viewerCtx, 'shell.read', {});
  assert.deepEqual(viewerState.notifications.map(notice => notice.id), ['2']);
  const acked = shell(viewerCtx, 'shell.ack', { id: '2' });
  assert.equal(acked.unread, 0);
  assert.equal(acked.notifications[0].read, true);
});

test('actor id reuse across OIDC subjects isolates settings, notifications and read rows', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const first = {
    id: 'reused', label: 'Reused One', role: 'viewer', issuer: 'issuer-a', subject: 'subject-one',
  };
  const second = {
    id: 'reused', label: 'Reused Two', role: 'viewer', issuer: 'issuer-a', subject: 'subject-two',
  };
  const firstKey = actorKeyFor(first);
  const secondKey = actorKeyFor(second);
  assert.notEqual(firstKey, secondKey);
  const members = [first, second];
  const firstCtx = ctxFor({
    db: store.db, member: first, actorKey: firstKey, members, auditRows: false,
  });
  const secondCtx = ctxFor({
    db: store.db, member: second, actorKey: secondKey, members, auditRows: false,
  });

  const firstNotice = seedAudit(store.db, {
    org: 'org-a', actor: firstKey, event: 'jobs.completed',
    target: 'first-target', summary: 'first-summary', at: 100,
  });
  const secondNotice = seedAudit(store.db, {
    org: 'org-a', actor: secondKey, event: 'telemetry.refresh',
    target: 'second-target', summary: 'second-summary', at: 200,
  });

  const firstState = shell(firstCtx, 'shell.read', {});
  assert.deepEqual(firstState.notifications.map(notice => notice.id), [firstNotice]);
  assert.equal(firstState.unread, 1);
  const secondState = shell(secondCtx, 'shell.read', {});
  assert.deepEqual(secondState.notifications.map(notice => notice.id), [secondNotice]);
  assert.equal(secondState.unread, 1);

  const savedFirst = shell(firstCtx, 'shell.save', { revision: 1, settings: { theme: 'dark' } });
  assert.equal(savedFirst.revision, 2);
  assert.equal(savedFirst.settings.theme, 'dark');
  assert.equal(shell(secondCtx, 'shell.read', {}).revision, 1);
  assert.equal(shell(secondCtx, 'shell.read', {}).settings.theme, 'system');

  const savedSecond = shell(secondCtx, 'shell.save', {
    revision: 1, settings: { language: 'ko' },
  });
  assert.equal(savedSecond.revision, 2);
  assert.equal(savedSecond.settings.language, 'ko');
  assert.equal(savedSecond.settings.theme, 'system');
  assert.equal(shell(firstCtx, 'shell.read', {}).settings.theme, 'dark');

  const settingsRows = store.db.prepare(
    'SELECT organization_id, actor_key, revision FROM console_shell_settings ORDER BY actor_key',
  ).all();
  assert.deepEqual(settingsRows.map(row => row.actor_key), [firstKey, secondKey].sort());
  assert.equal(settingsRows.every(row => row.actor_key !== 'reused'), true);

  const ackedFirst = shell(firstCtx, 'shell.ack', { id: firstNotice });
  assert.equal(ackedFirst.notifications[0].id, firstNotice);
  assert.equal(ackedFirst.notifications[0].read, true);
  assert.equal(ackedFirst.unread, 0);

  const secondAfter = shell(secondCtx, 'shell.read', {});
  assert.deepEqual(secondAfter.notifications.map(notice => notice.id), [secondNotice]);
  assert.equal(secondAfter.notifications[0].read, false);
  assert.equal(secondAfter.unread, 1);
  throwsRequest(() => shell(secondCtx, 'shell.ack', { id: firstNotice }), 404, 'not-found');

  shell(secondCtx, 'shell.ack', { id: secondNotice });
  const ackRows = store.db.prepare(
    'SELECT organization_id, actor_key, notification_id FROM console_shell_notice_ack ORDER BY actor_key',
  ).all();
  assert.equal(ackRows.length, 2);
  assert.deepEqual(ackRows.map(row => row.actor_key), [firstKey, secondKey].sort());
  assert.deepEqual(
    ackRows.map(row => row.notification_id).sort(),
    [firstNotice, secondNotice].sort(),
  );
  assert.equal(
    store.db.prepare('SELECT COUNT(*) AS count FROM console_shell_notice_ack WHERE actor_key = ?')
      .get('reused').count,
    0,
  );
});

test('approval badge counts eligible tasks only for verified admins without leaking queue data', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const calls = [];
  const approval = (ctx, action, payload) => {
    calls.push({ action, payload, actorKey: ctx.actorKey, org: ctx.config.organization.id });
    return {
      items: [
        { id: 'task-secret-1', canDecide: true, target: 'secret-device' },
        { id: 'task-secret-2', canDecide: false, target: 'secret-device' },
        { id: 'task-secret-3', canDecide: 'true', target: 'secret-device' },
        { id: 'task-secret-4', canDecide: true, target: 'secret-device' },
        null,
      ],
      total: 77,
      secret: 'queue-private-field',
    };
  };

  const adminCtx = ctxFor({
    db: store.db, member: ADMIN, actorKey: ADMIN_KEY, approval,
  });
  const adminState = shell(adminCtx, 'shell.read', {});
  assert.deepEqual(adminState.badges, { notifications: 0, approval: 2 });
  assert.equal(calls.length, 1);
  assert.deepEqual(calls[0], {
    action: 'approval.list',
    payload: {},
    actorKey: ADMIN_KEY,
    org: 'org-a',
  });
  const serialized = JSON.stringify(adminState);
  for (const hidden of [
    'task-secret-1', 'task-secret-3', 'secret-device', 'queue-private-field', 'canDecide',
  ]) {
    assert.equal(serialized.includes(hidden), false, `leaked ${hidden}`);
  }

  const explicitZero = shell(
    ctxFor({
      db: store.db, member: ADMIN, actorKey: ADMIN_KEY,
      approval: () => ({ items: [] }),
    }),
    'shell.read', {},
  );
  assert.deepEqual(explicitZero.badges, { notifications: 0, approval: 0 });

  const viewerCtx = ctxFor({
    db: store.db, member: VIEWER, actorKey: VIEWER_KEY, approval,
  });
  const viewerState = shell(viewerCtx, 'shell.read', {});
  assert.deepEqual(viewerState.badges, { notifications: 0 });
  assert.equal('approval' in viewerState.badges, false);

  const spoofedAdmin = ctxFor({
    db: store.db, member: VIEWER, actorKey: VIEWER_KEY, admin: true, approval,
  });
  assert.deepEqual(shell(spoofedAdmin, 'shell.read', {}).badges, { notifications: 0 });

  const demotedAdmin = ctxFor({
    db: store.db, member: ADMIN, actorKey: ADMIN_KEY, admin: false, approval,
  });
  assert.deepEqual(shell(demotedAdmin, 'shell.read', {}).badges, { notifications: 0 });
  assert.equal(calls.length, 1);
});

test('approval badge is omitted when approval state is unavailable or malformed', t => {
  isolateEnv(t);
  const unavailable = [
    () => { throw new Error('no such table: console_devices'); },
    () => { throw new RequestError(503, 'unavailable'); },
    () => null,
    () => ({ items: 'not-an-array' }),
    () => ({}),
  ];
  for (const approval of unavailable) {
    const isolated = makeStore(t);
    const ctx = ctxFor({ db: isolated.db, member: ADMIN, actorKey: ADMIN_KEY, approval });
    const state = shell(ctx, 'shell.read', {});
    assert.deepEqual(state.badges, { notifications: 0 });
    assert.equal('approval' in state.badges, false);
    const saved = shell(ctx, 'shell.save', { revision: state.revision, settings: { theme: 'dark' } });
    assert.equal(saved.settings.theme, 'dark');
    assert.equal(saved.unread, 1);
    assert.deepEqual(saved.badges, { notifications: 1 });
    assert.equal('approval' in saved.badges, false);
  }
});

test('production approval badge requires the exact real connection table', t => {
  isolateEnv(t);

  const absent = makeStore(t);
  const absentCtx = ctxFor({ db: absent.db, member: ADMIN, actorKey: ADMIN_KEY });
  const absentState = shell(absentCtx, 'shell.read', {});
  assert.deepEqual(absentState.badges, { notifications: 0 });
  assert.equal('approval' in absentState.badges, false);
  const absentSaved = shell(absentCtx, 'shell.save', {
    revision: absentState.revision, settings: { theme: 'dark' },
  });
  assert.equal(absentSaved.unread, 1);
  assert.deepEqual(absentSaved.badges, { notifications: 1 });
  assert.equal('approval' in absentSaved.badges, false);

  const dummy = makeStore(t);
  dummy.db.exec(`
    CREATE TABLE console_connection_probe (
      id TEXT PRIMARY KEY,
      org TEXT NOT NULL,
      actor TEXT NOT NULL,
      status TEXT NOT NULL
    );
  `);
  dummy.db.prepare(
    'INSERT INTO console_connection_probe (id, org, actor, status) VALUES (?, ?, ?, ?)',
  ).run('secret-probe-task', 'org-b', OTHER_VIEWER_KEY, 'approved');
  const dummyState = shell(
    ctxFor({ db: dummy.db, member: ADMIN, actorKey: ADMIN_KEY }),
    'shell.read', {},
  );
  assert.deepEqual(dummyState.badges, { notifications: 0 });
  assert.equal('approval' in dummyState.badges, false);
  assert.equal(JSON.stringify(dummyState).includes('secret-probe-task'), false);

  const policyOnly = makeStore(t);
  policyOnly.db.exec(`
    CREATE TABLE console_device_policy_state (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL,
      secret TEXT NOT NULL
    );
    CREATE TABLE console_device_policy_assignment (
      id TEXT PRIMARY KEY,
      organization_id TEXT NOT NULL
    );
  `);
  policyOnly.db.prepare(
    `INSERT INTO console_device_policy_state (id, organization_id, secret)
     VALUES (?, ?, ?)`,
  ).run('secret-policy-row', 'org-a', 'policy-private-field');
  const policyOnlyState = shell(
    ctxFor({ db: policyOnly.db, member: ADMIN, actorKey: ADMIN_KEY }),
    'shell.read', {},
  );
  assert.deepEqual(policyOnlyState.badges, { notifications: 0 });
  assert.equal('approval' in policyOnlyState.badges, false);
  assert.equal(JSON.stringify(policyOnlyState).includes('policy-private-field'), false);

  const present = makeStore(t);
  initializeConnectionSchema(present.db);
  assert.equal(
    present.db.prepare('SELECT COUNT(*) AS count FROM console_connection_request').get().count,
    0,
  );
  const presentCtx = ctxFor({ db: present.db, member: ADMIN, actorKey: ADMIN_KEY });
  const presentState = shell(presentCtx, 'shell.read', {});
  assert.deepEqual(presentState.badges, { notifications: 0, approval: 0 });

  seedAudit(present.db, {
    org: 'org-a', actor: OTHER_VIEWER_KEY, event: 'jobs.completed',
    target: 'other-target', summary: 'other-summary', at: 100,
  });
  const presentWithAudit = shell(presentCtx, 'shell.read', {});
  assert.deepEqual(presentWithAudit.badges, { notifications: 1, approval: 0 });
  assert.equal(JSON.stringify(presentWithAudit).includes('other-target'), false);
});

test('production approval badge lookup leaves no permanent expiry or audit changes', t => {
  isolateEnv(t);
  for (const auditFails of [false, true]) {
    const store = makeStore(t);
    initializeConnectionSchema(store.db);
    const expiresAt = START - 1;
    const issuedAt = expiresAt - 120_000;
    const requestId = `expired-${auditFails ? 'audit-fail' : 'audit-ok'}`;
    insertConnectionRequest(store.db, { requestId, issuedAt, expiresAt });
    if (auditFails) {
      store.db.exec(`
        CREATE TRIGGER fail_console_audit
        BEFORE INSERT ON console_audit
        BEGIN
          SELECT RAISE(ABORT, 'audit unavailable');
        END;
      `);
    }
    const requestsBefore = store.db.prepare(
      'SELECT * FROM console_connection_request',
    ).all();
    const auditBefore = store.db.prepare('SELECT * FROM console_audit').all();
    const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
    stubConsoleDevice(ctx);
    const state = shell(ctx, 'shell.read', {});
    assert.equal(state.unread, 0);
    if (auditFails) {
      assert.deepEqual(state.badges, { notifications: 0 });
      assert.equal('approval' in state.badges, false);
    } else {
      assert.deepEqual(state.badges, { notifications: 0, approval: 0 });
    }
    assert.deepEqual(
      store.db.prepare('SELECT * FROM console_connection_request').all(),
      requestsBefore,
    );
    assert.deepEqual(
      store.db.prepare('SELECT * FROM console_audit').all(),
      auditBefore,
    );
  }
});

test('production approval badge counts pending work and reflects inactive sessions', t => {
  isolateEnv(t);
  const store = makeStore(t);
  initializeConnectionSchema(store.db);
  insertConnectionRequest(store.db, {
    requestId: 'pending-request',
    issuedAt: START,
    expiresAt: START + 120_000,
    updatedAt: START,
  });
  const requestsBefore = store.db.prepare(
    'SELECT * FROM console_connection_request',
  ).all();
  const auditBefore = store.db.prepare('SELECT * FROM console_audit').all();
  assert.equal(requestsBefore.length, 1);
  assert.equal(requestsBefore[0].state, 'pending');
  assert.deepEqual(auditBefore, []);
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  stubConsoleDevice(ctx);

  const pendingState = shell(ctx, 'shell.read', {});
  assert.deepEqual(pendingState.badges, { notifications: 0, approval: 1 });
  assert.deepEqual(
    store.db.prepare('SELECT * FROM console_connection_request').all(),
    requestsBefore,
  );
  assert.deepEqual(
    store.db.prepare('SELECT * FROM console_audit').all(),
    auditBefore,
  );

  let checkedHash = null;
  ctx.isConsoleSessionActive = hash => {
    checkedHash = hash;
    return false;
  };
  const inactiveState = shell(ctx, 'shell.read', {});
  assert.equal(checkedHash, CONNECTION_SESSION_HASH);
  assert.deepEqual(inactiveState.badges, { notifications: 0, approval: 0 });
  assert.deepEqual(
    store.db.prepare('SELECT * FROM console_connection_request').all(),
    requestsBefore,
  );
  assert.deepEqual(
    store.db.prepare('SELECT * FROM console_audit').all(),
    auditBefore,
  );
});

test('unread totals count every scoped row and acking advances the bounded unread window', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const unreadIds = [];
  store.db.exec('BEGIN');
  try {
    for (let i = 1; i <= 130; i += 1) {
      unreadIds.push(seedAudit(store.db, {
        org: 'org-a', actor: VIEWER_KEY, event: 'jobs.completed',
        target: `target-${i}`, summary: `summary-${i}`, at: i,
      }));
    }
    seedAudit(store.db, {
      org: 'org-a', actor: OTHER_VIEWER_KEY, event: 'jobs.completed',
      target: 'other-target', summary: 'other-summary', at: 999,
    });
    seedAudit(store.db, {
      org: 'org-b', actor: VIEWER_KEY, event: 'jobs.completed',
      target: 'other-org-target', summary: 'other-org-summary', at: 1000,
    });
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }

  const viewerCtx = ctxFor({ db: store.db, member: VIEWER, actorKey: VIEWER_KEY });
  const initial = shell(viewerCtx, 'shell.read', {});
  assert.equal(initial.unread, 130);
  assert.deepEqual(initial.badges, { notifications: 130 });
  assert.equal(initial.notifications.length, 100);
  assert.equal(initial.notifications[0].id, unreadIds[129]);
  assert.equal(initial.notifications[0].at, 130);
  assert.equal(initial.notifications[99].id, unreadIds[30]);
  assert.equal(initial.notifications[99].at, 31);
  assert.equal(initial.notifications.every(notice => notice.read === false), true);

  const acked = shell(viewerCtx, 'shell.ack', { id: unreadIds[129] });
  assert.equal(acked.unread, 129);
  assert.deepEqual(acked.badges, { notifications: 129 });
  assert.equal(acked.notifications.length, 100);
  assert.equal(acked.notifications[0].id, unreadIds[128]);
  assert.equal(acked.notifications[0].at, 129);
  assert.equal(acked.notifications[99].id, unreadIds[29]);
  assert.equal(acked.notifications[99].at, 30);
  assert.equal(acked.notifications.every(notice => notice.read === false), true);

  const storedUnread = store.db.prepare(
    `SELECT COUNT(*) AS count
     FROM console_audit a
     WHERE a.org = 'org-a' AND a.actor = ?
       AND NOT EXISTS (
         SELECT 1 FROM console_shell_notice_ack k
         WHERE k.organization_id = 'org-a' AND k.actor_key = ?
           AND k.notification_id = CAST(a.id AS TEXT)
       )`,
  ).get(VIEWER_KEY, VIEWER_KEY);
  assert.equal(storedUnread.count, acked.unread);
});

test('production approval badge counts eligible work beyond the first 100 pending rows', t => {
  isolateEnv(t);
  const store = makeStore(t);
  initializeConnectionSchema(store.db);
  for (let index = 0; index < 100; index += 1) {
    insertConnectionRequest(store.db, {
      requestId: `own-${String(index).padStart(3, '0')}`,
      operatorKey: ADMIN_KEY,
      attemptId: randomUUID(),
      issuedAt: START - 10_000 + index,
      expiresAt: START + 120_000,
    });
  }
  insertConnectionRequest(store.db, {
    requestId: 'eligible-101',
    operatorKey: VIEWER_KEY,
    attemptId: randomUUID(),
    issuedAt: START - 5_000,
    expiresAt: START + 120_000,
  });
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  stubConsoleDevice(ctx);
  const state = shell(ctx, 'shell.read', {});
  assert.equal(state.unread, 0);
  assert.deepEqual(state.badges, { notifications: 0, approval: 1 });
});

test('approval badge follows injected pagination with valid requestId rows and keeps the legacy single page', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const firstItems = Array.from({ length: 100 }, (_, index) =>
    paginationRow(`req-page-${String(index).padStart(3, '0')}`, index === 0 || index === 99));
  const secondItems = [
    paginationRow('req-page-100', true),
    paginationRow('req-page-101', false),
  ];
  const calls = [];
  const approval = (ctx, action, payload) => {
    calls.push({ action, payload, actorKey: ctx.actorKey, org: ctx.config.organization.id });
    if (payload.after === undefined) {
      return { items: firstItems, nextAfter: firstItems.at(-1).requestId };
    }
    if (payload.after === firstItems.at(-1).requestId) return { items: secondItems };
    throw new Error(`unexpected approval cursor: ${payload.after}`);
  };
  const adminCtx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, approval });
  const state = shell(adminCtx, 'shell.read', {});
  assert.deepEqual(state.badges, { notifications: 0, approval: 3 });
  assert.deepEqual(calls, [
    { action: 'approval.list', payload: {}, actorKey: ADMIN_KEY, org: 'org-a' },
    {
      action: 'approval.list',
      payload: { after: firstItems.at(-1).requestId },
      actorKey: ADMIN_KEY,
      org: 'org-a',
    },
  ]);
  const serialized = JSON.stringify(state);
  for (const hidden of [
    'req-page-000', 'req-page-099', 'req-page-100', 'req-page-101', 'canDecide',
  ]) {
    assert.equal(serialized.includes(hidden), false, `leaked ${hidden}`);
  }

  const singleCalls = [];
  const singleCtx = ctxFor({
    db: store.db,
    member: ADMIN,
    actorKey: ADMIN_KEY,
    approval: (ctx, action, payload) => {
      singleCalls.push({ action, payload });
      return {
        items: [
          paginationRow('req-single-1', true),
          paginationRow('req-single-2', false),
        ],
      };
    },
  });
  const singleState = shell(singleCtx, 'shell.read', {});
  assert.deepEqual(singleState.badges, { notifications: 0, approval: 1 });
  assert.deepEqual(singleCalls, [{ action: 'approval.list', payload: {} }]);
});

test('approval badge is omitted when injected pagination misanchors, duplicates ids, or exceeds a page', t => {
  isolateEnv(t);
  const store = makeStore(t);
  const assertOmitted = (approval, label) => {
    const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY, approval });
    const state = shell(ctx, 'shell.read', {});
    assert.deepEqual(state.badges, { notifications: 0 }, label);
    assert.equal('approval' in state.badges, false, label);
  };

  const anchored = [
    paginationRow('req-anchor-1', true),
    paginationRow('req-anchor-2', true),
  ];
  assertOmitted((ctx, action, payload) => {
    if (payload.after === undefined) return { items: anchored, nextAfter: 'req-other' };
    if (payload.after === 'req-other') {
      return { items: [paginationRow('req-anchor-3', true)] };
    }
    return { items: [] };
  }, 'nextAfter must match the last requestId');

  const duplicateFirst = [
    paginationRow('req-duplicate-1', true),
    paginationRow('req-duplicate-2', true),
  ];
  assertOmitted((ctx, action, payload) => {
    if (payload.after === undefined) {
      return { items: duplicateFirst, nextAfter: duplicateFirst.at(-1).requestId };
    }
    if (payload.after === duplicateFirst.at(-1).requestId) {
      return {
        items: [
          paginationRow('req-duplicate-2', true),
          paginationRow('req-duplicate-3', true),
        ],
      };
    }
    return { items: [] };
  }, 'duplicate requestId across pages');

  const oversized = Array.from({ length: 101 }, (_, index) =>
    paginationRow(`req-over-${String(index).padStart(3, '0')}`, true));
  assertOmitted(() => ({ items: oversized }), 'page larger than 100 items');
});

test('production approval badge counts eligible pending rows beyond 100 without reading decision history', t => {
  isolateEnv(t);
  const store = makeStore(t);
  initializeConnectionSchema(store.db);
  insertConnectionRequest(store.db, {
    requestId: 'history-active-approved',
    operatorKey: VIEWER_KEY,
    attemptId: randomUUID(),
    state: 'pending',
    approvalState: 'approved',
    issuedAt: START - 2_000,
    expiresAt: START + 120_000,
    updatedAt: START,
  });
  const historyRows = [
    { state: 'revoked', approvalState: 'approved' },
    { state: 'expired', approvalState: 'pending' },
    { state: 'rejected', approvalState: 'rejected' },
    { state: 'cancelled', approvalState: 'pending' },
  ];
  historyRows.forEach(({ state, approvalState }, index) => {
    insertConnectionRequest(store.db, {
      requestId: `history-${state}-${index}`,
      operatorKey: VIEWER_KEY,
      attemptId: randomUUID(),
      state,
      approvalState,
      issuedAt: START - 2_500 + index,
      expiresAt: state === 'expired' ? START - 1 : START + 120_000,
      updatedAt: START + index + 1,
    });
  });
  const eligibleCount = 105;
  for (let index = 0; index < eligibleCount; index += 1) {
    insertConnectionRequest(store.db, {
      requestId: `eligible-${String(index).padStart(3, '0')}`,
      operatorKey: VIEWER_KEY,
      attemptId: randomUUID(),
      issuedAt: START - 10_000 + index,
      expiresAt: START + 120_000,
      updatedAt: START - 10_000 + index,
    });
  }
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  stubConsoleDevice(ctx);
  const historyReads = watchDecisionHistoryReads(store.db);
  let state;
  let observedRequestQueries;
  try {
    state = shell(ctx, 'shell.read', {});
    observedRequestQueries = historyReads.requestQueries;
  } finally {
    historyReads.restore();
  }
  assert.ok(observedRequestQueries > 0, 'badge must read pending rows through the real database');
  assert.deepEqual(historyReads.violations, []);
  assert.equal(state.unread, 0);
  assert.deepEqual(state.badges, { notifications: 0, approval: eligibleCount });
});

function insertPendingBatch(db, options) {
  const {
    requestPrefix,
    count,
    operatorKey,
    deviceId = CONNECTION_DEVICE_ID,
    attemptPrefix = '00000000-0000-4000-8000-',
  } = options;
  const issuedBase = START - 20_000;
  db.prepare(`
    WITH RECURSIVE seq(i) AS (
      SELECT 0
      UNION ALL
      SELECT i + 1 FROM seq WHERE i < ?
    )
    INSERT INTO console_connection_request (
      organization_id, request_id, device_id, binding, generation, mode, client,
      attempt_id, operator_key, session_revision_hash, state, consent_state,
      approval_state, approver_key, issued_at, expires_at, updated_at, consent_at,
      consent_sequence, consent_policy_version, consent_binding, consent_generation,
      approval_at, opened_at, opened_by_key, ended_at, reason
    )
    SELECT
      ?, ? || printf('%05d', i), ?, ?, 1, 'desktop', 'app',
      ? || printf('%012d', i), ?, ?, 'pending', 'none',
      'pending', NULL, ? + i, ?, ? + i, NULL,
      NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL, NULL
    FROM seq
  `).run(
    count - 1,
    ORG_A.id, requestPrefix, deviceId, CONNECTION_BINDING,
    attemptPrefix, operatorKey, CONNECTION_SESSION_HASH,
    issuedBase, START + 120_000, issuedBase,
  );
}

function fingerprintRows(db, sql) {
  const rows = db.prepare(sql).all();
  return {
    rows: rows.length,
    digest: createHash('sha256').update(JSON.stringify(rows)).digest('hex'),
  };
}

test('production approval badge finds one independent pending request after 10,000 own requests', t => {
  isolateEnv(t);
  const store = makeStore(t);
  initializeConnectionSchema(store.db);
  store.db.exec('BEGIN');
  try {
    insertPendingBatch(store.db, {
      requestPrefix: 'own-',
      count: 10_000,
      operatorKey: ADMIN_KEY,
    });
    insertConnectionRequest(store.db, {
      requestId: 'zz-eligible-10001',
      operatorKey: VIEWER_KEY,
      attemptId: '22222222-2222-4222-8222-222222222222',
      issuedAt: START - 1_000,
      expiresAt: START + 120_000,
      updatedAt: START,
    });
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  stubConsoleDevice(ctx);
  const state = shell(ctx, 'shell.read', {});
  assert.equal(state.unread, 0);
  assert.deepEqual(state.badges, { notifications: 0, approval: 1 });
});

test('production approval badge skips 10,000 suspended requests and leaves decisions and audit untouched', t => {
  isolateEnv(t);
  const store = makeStore(t);
  initializeConnectionSchema(store.db);
  const suspendedDeviceId = 'device-suspended';
  store.db.exec('BEGIN');
  try {
    insertPendingBatch(store.db, {
      requestPrefix: 'suspended-',
      count: 10_000,
      operatorKey: VIEWER_KEY,
      deviceId: suspendedDeviceId,
      attemptPrefix: '00000000-0000-4000-9000-',
    });
    insertConnectionRequest(store.db, {
      requestId: 'zz-eligible-10001',
      operatorKey: VIEWER_KEY,
      attemptId: '33333333-3333-4333-8333-333333333333',
      issuedAt: START - 1_000,
      expiresAt: START + 120_000,
      updatedAt: START,
    });
    store.db.exec('COMMIT');
  } catch (error) {
    store.db.exec('ROLLBACK');
    throw error;
  }
  const decisionsBefore = fingerprintRows(
    store.db, 'SELECT * FROM console_connection_request ORDER BY request_id',
  );
  const auditBefore = fingerprintRows(store.db, 'SELECT * FROM console_audit ORDER BY id');
  const ctx = ctxFor({ db: store.db, member: ADMIN, actorKey: ADMIN_KEY });
  const activeDevice = stubConsoleDevice(ctx);
  const suspendedDevice = { ...activeDevice, id: suspendedDeviceId, suspended: true };
  const lookup = ctx.registry.consoleDevice;
  ctx.registry.consoleDevice = (member, id) => {
    if (id !== suspendedDevice.id) return lookup(member, id);
    assert.equal(member, ctx.member);
    return suspendedDevice;
  };
  const state = shell(ctx, 'shell.read', {});
  assert.equal(state.unread, 0);
  assert.deepEqual(state.badges, { notifications: 0, approval: 1 });
  assert.deepEqual(
    fingerprintRows(store.db, 'SELECT * FROM console_connection_request ORDER BY request_id'),
    decisionsBefore,
  );
  assert.deepEqual(
    fingerprintRows(store.db, 'SELECT * FROM console_audit ORDER BY id'),
    auditBefore,
  );
});
