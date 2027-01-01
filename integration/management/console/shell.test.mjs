import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { RequestError } from '../server/http.mjs';
import { shell } from './shell.mjs';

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
  return {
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
