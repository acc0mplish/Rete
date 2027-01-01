import { test } from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '../server/http.mjs';
import { telemetry } from './telemetry.mjs';
import { insights } from './insights.mjs';

const NOW = 1_800_000_000_000;
const ORG = 'org-acme';
const SCOPE = 'scope-1';
const ACTOR_A = 'a'.repeat(64);
const ACTOR_B = 'b'.repeat(64);
const MEMBER = Object.freeze({
  id: 'member-admin',
  issuer: 'https://id.example',
  subject: 'admin-subject',
});

function makeDb() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE console_audit (
      id INTEGER PRIMARY KEY,
      org TEXT NOT NULL,
      actor TEXT NOT NULL,
      at INTEGER NOT NULL,
      event TEXT NOT NULL,
      target TEXT NOT NULL,
      summary TEXT NOT NULL
    )
  `);
  return db;
}

function insertAudit(db, entry) {
  const row = {
    org: ORG,
    actor: ACTOR_A,
    target: 'dev-1',
    event: 'test.event',
    summary: 'summary',
    ...entry,
  };
  db.prepare(`
    INSERT INTO console_audit (id, org, actor, at, event, target, summary)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(row.id, row.org, row.actor, row.at, row.event, row.target, row.summary);
}

function assertRequestError(fn, status, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof RequestError);
    assert.equal(error.status, status);
    if (code !== undefined) assert.equal(error.code, code);
    return true;
  });
}

function makeCtx(overrides = {}) {
  const admin = Object.hasOwn(overrides, 'admin') ? overrides.admin : true;
  const requireAdmin = overrides.requireAdmin ?? (() => {
    if (!admin) throw new RequestError(403, 'forbidden');
  });
  return {
    db: overrides.db,
    member: overrides.member ?? MEMBER,
    session: overrides.session ?? { organization: { id: ORG }, scopeRevision: SCOPE },
    config: overrides.config ?? { organization: { id: ORG } },
    registry: overrides.registry ?? {},
    now: Object.hasOwn(overrides, 'now') ? overrides.now : NOW,
    admin,
    requireAdmin,
  };
}

function makeDevice(id, options = {}) {
  const device = {
    id,
    name: `Device ${id}`,
    group: options.group ?? null,
    site: { id: 'site-1', label: 'HQ' },
    lastReportAt: options.reportState === 'normal' || !Object.hasOwn(options, 'reportState')
      ? new Date(NOW).toISOString()
      : null,
  };
  if (options.omitReportState !== true) {
    device.reportState = options.reportState ?? 'normal';
  }
  if (options.reportSuspended !== undefined) device.reportSuspended = options.reportSuspended;
  if (options.omitVersionTarget !== true) {
    device.versionTarget = options.versionTarget ?? { state: 'met', target: 10 };
  }
  return device;
}

function consoleRecord(id) {
  return {
    id,
    site: 'HQ',
    generation: 1,
    binding: `binding-${id}`,
    sequence: 1,
    hasReport: true,
    suspended: false,
  };
}

function pageRegistry(pages, options = {}) {
  const calls = [];
  const statsCalls = [];
  const devices = pages.flat();
  const registry = {
    calls,
    statsCalls,
    list(member, params) {
      calls.push({
        member,
        limit: params.get('limit'),
        cursor: params.get('cursor'),
        hasCursor: params.has('cursor'),
      });
      const cursor = params.get('cursor');
      const index = cursor === null ? 0 : Number(cursor.slice(1));
      const items = pages[index] ?? [];
      return {
        items,
        scopeRevision: options.scopeRevision ?? SCOPE,
        nextCursor: index + 1 < pages.length ? `p${index + 1}` : null,
      };
    },
    consoleDevice(member, id) {
      if (options.consoleDevice) return options.consoleDevice(member, id);
      if (devices.some(device => device.id === id)) return consoleRecord(id);
      throw new RequestError(404, 'not-found');
    },
  };
  if (options.listError) {
    registry.list = () => {
      throw options.listError;
    };
  }
  if (options.sessionStats !== undefined) {
    registry.consoleSessionStats = member => {
      statsCalls.push(member);
      return options.sessionStats(member);
    };
  }
  return registry;
}

function createTelemetryTables(db) {
  const probeCtx = {
    db,
    member: MEMBER,
    session: { organization: { id: ORG }, scopeRevision: SCOPE },
    config: { organization: { id: ORG } },
    registry: { consoleDevice: (member, id) => consoleRecord(id) },
    now: NOW,
    admin: true,
  };
  telemetry(probeCtx, 'telemetry.read', { id: 'schema-probe' });
}

function setTelemetry(db, id, overrides = {}) {
  const observedAt = Object.hasOwn(overrides, 'observedAt') ? overrides.observedAt : NOW;
  const route = Object.hasOwn(overrides, 'route') ? overrides.route : 'relay';
  const rttMs = Object.hasOwn(overrides, 'rttMs') ? overrides.rttMs : 40;
  const error = Object.hasOwn(overrides, 'error') ? overrides.error : null;
  db.prepare(`
    INSERT OR REPLACE INTO console_telemetry_state
      (organization_id, device_id, binding, generation, site, observed_at,
       disk_total, disk_free, route, rtt_ms, pairing, auth, error,
       applied_version, confirmed_applied_version, last_sequence)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ORG, id, `binding-${id}`, 1, 'HQ', observedAt,
    1000, 500, route, rttMs, null, null, error,
    null, null, 1,
  );
}

test('audit.list returns concrete org-scoped rows with real device and group mapping', () => {
  const db = makeDb();
  insertAudit(db, {
    id: 1, at: NOW - 5000, actor: ACTOR_A, target: 'dev-ghost',
    event: 'device.removed', summary: 'ghost removed',
  });
  insertAudit(db, {
    id: 2, at: NOW - 4000, actor: ACTOR_A, target: 'dev-1',
    event: 'telemetry.permissions.requested', summary: 'version 2 requested',
  });
  insertAudit(db, {
    id: 3, at: NOW - 3000, actor: ACTOR_B, target: 'grp-ops',
    event: 'group.updated', summary: 'renamed operations',
  });
  insertAudit(db, {
    id: 4, at: NOW - 2000, actor: ACTOR_A, target: 'console-settings',
    event: 'shell.settings.save', summary: 'console settings updated',
  });
  insertAudit(db, {
    id: 5, at: NOW - 1000, actor: ACTOR_B, target: 'dev-1',
    event: 'job.started', summary: 'other organization', org: 'org-other',
  });
  const registry = pageRegistry([[
    makeDevice('dev-1', { group: { id: 'grp-ops', label: 'Operations' } }),
    makeDevice('dev-2', { group: { id: 'grp-fin', label: 'Finance' } }),
  ]]);
  const ctx = makeCtx({ db, registry });
  const window = { from: NOW - 6000, to: NOW };

  const first = insights(ctx, 'audit.list', { ...window, limit: 2 });
  assert.deepEqual(first, {
    items: [
      {
        id: 4, at: NOW - 2000, actor: ACTOR_A, target: 'console-settings',
        device: null, group: null, event: 'shell.settings.save',
        summary: 'console settings updated',
      },
      {
        id: 3, at: NOW - 3000, actor: ACTOR_B, target: 'grp-ops',
        device: null, group: 'grp-ops', event: 'group.updated',
        summary: 'renamed operations',
      },
    ],
    next: 3,
    asOf: NOW,
  });
  assert.equal(registry.calls.length, 1);
  assert.equal(registry.calls[0].member, MEMBER);
  assert.equal(registry.calls[0].limit, '100');
  assert.equal(registry.calls[0].hasCursor, false);

  const second = insights(ctx, 'audit.list', { ...window, limit: 2, before: first.next });
  assert.equal(second.next, null);
  assert.deepEqual(second.items.map(item => item.id), [2, 1]);
  assert.equal(second.items[0].device, 'dev-1');
  assert.equal(second.items[0].group, 'grp-ops');
  assert.equal(second.items[1].device, null);
  assert.equal(second.items[1].group, null);

  const byDevice = insights(ctx, 'audit.list', { ...window, limit: 10, device: 'dev-1' });
  assert.deepEqual(byDevice.items.map(item => item.id), [2]);
  const ghost = insights(ctx, 'audit.list', { ...window, limit: 10, device: 'dev-ghost' });
  assert.deepEqual(ghost.items, []);
  const byGroup = insights(ctx, 'audit.list', { ...window, limit: 10, group: 'grp-ops' });
  assert.deepEqual(byGroup.items.map(item => item.id), [3, 2]);
  const emptyGroup = insights(ctx, 'audit.list', { ...window, limit: 10, group: 'grp-fin' });
  assert.deepEqual(emptyGroup.items, []);
  const mismatched = insights(ctx, 'audit.list', {
    ...window, limit: 10, device: 'dev-1', group: 'grp-fin',
  });
  assert.deepEqual(mismatched.items, []);
  const byEvent = insights(ctx, 'audit.list', {
    ...window, limit: 10, event: 'shell.settings.save',
  });
  assert.deepEqual(byEvent.items.map(item => item.id), [4]);
  const inclusive = insights(ctx, 'audit.list', {
    from: NOW - 3000, to: NOW - 2000, limit: 10,
  });
  assert.deepEqual(inclusive.items.map(item => item.id), [4, 3]);
});

test('audit payload and epoch validation, auth, scope and errors are strict', () => {
  const ctx = makeCtx();
  const valid = { from: NOW - 1000, to: NOW, limit: 10 };
  const invalidPayloads = [
    null,
    [],
    {},
    { ...valid, from: -1 },
    { ...valid, from: NOW + 0.5 },
    { ...valid, to: NOW - 2000 },
    { ...valid, from: '0' },
    { ...valid, to: Number.MAX_SAFE_INTEGER + 1 },
    { ...valid, limit: 0 },
    { ...valid, limit: 1001 },
    { ...valid, limit: 1.5 },
    { ...valid, before: -1 },
    { ...valid, before: 1.5 },
    { ...valid, device: '' },
    { ...valid, device: 7 },
    { ...valid, group: 'bad\u0000group' },
    { ...valid, event: 'x'.repeat(300) },
    { ...valid, extra: true },
  ];
  for (const payload of invalidPayloads) {
    assertRequestError(() => insights(ctx, 'audit.list', payload), 400, 'invalid-payload');
  }
  assertRequestError(() => insights(ctx, 'audit.export', { ...valid, limit: 1001 }),
    400, 'invalid-payload');
  assertRequestError(() => insights(makeCtx({ db: makeDb(), now: -1 }), 'audit.list', valid),
    400, 'invalid-time');

  const nonAdmin = makeCtx({ db: makeDb(), admin: false });
  assertRequestError(() => insights(nonAdmin, 'audit.list', valid), 403, 'forbidden');
  const inconsistentAdmin = makeCtx({
    db: makeDb(), admin: false, requireAdmin: () => {},
  });
  assertRequestError(() => insights(inconsistentAdmin, 'audit.list', valid), 403, 'forbidden');

  const db = makeDb();
  insertAudit(db, {
    id: 1, at: NOW - 1000, actor: ACTOR_A, target: 'dev-1',
    event: 'test.event', summary: 'summary',
  });
  const wrongScope = pageRegistry([[makeDevice('dev-1')]], { scopeRevision: 'scope-other' });
  assertRequestError(
    () => insights(makeCtx({ db, registry: wrongScope }), 'audit.list', valid),
    409,
    'stale-scope',
  );
  assertRequestError(
    () => insights(makeCtx({ db, registry: {} }), 'audit.list', valid),
    503,
    'unavailable',
  );
  assertRequestError(() => insights(makeCtx(), 'audit.list', valid), 503, 'unavailable');
  assertRequestError(() => insights(makeCtx({ db }), 'audit.unknown', valid),
    404, 'unknown-action');

  let calls = 0;
  const freshCtx = makeCtx({
    db: makeDb(),
    requireAdmin: () => {
      calls += 1;
      if (calls > 1) throw new RequestError(403, 'forbidden');
    },
  });
  assertRequestError(
    () => insights(freshCtx, 'audit.list', valid),
    403,
    'forbidden',
  );
  assert.equal(calls, 2);
});

test('audit.export filters scoped rows and neutralizes RFC4180/CSV injection', () => {
  const db = makeDb();
  insertAudit(db, {
    id: 1, at: NOW - 4000, actor: ACTOR_A, target: 'dev-1',
    event: 'telemetry.permissions.requested', summary: 'normal, "quoted" café',
  });
  insertAudit(db, {
    id: 2, at: NOW - 3000, actor: ACTOR_B, target: '=SUM(A1:A2)',
    event: '@cmd', summary: '+danger',
  });
  insertAudit(db, {
    id: 3, at: NOW - 2000, actor: ACTOR_A, target: 'dev-2',
    event: 'device.updated', summary: 'line1\nline2\u0000\u0007',
  });
  insertAudit(db, {
    id: 4, at: NOW - 1000, actor: ACTOR_B, target: 'grp-ops',
    event: 'group.updated', summary: ' =1+1\t\u0001',
  });
  insertAudit(db, {
    id: 5, at: NOW - 500, actor: ACTOR_B, target: 'dev-1',
    event: 'job.started', summary: 'secret other org', org: 'org-other',
  });
  insertAudit(db, {
    id: 6, at: NOW - 10_000, actor: ACTOR_A, target: 'dev-1',
    event: 'old.event', summary: 'outside window',
  });
  const registry = pageRegistry([[
    makeDevice('dev-1', { group: { id: 'grp-ops', label: 'Operations' } }),
    makeDevice('dev-2', { group: { id: 'grp-fin', label: 'Finance' } }),
  ]]);
  const ctx = makeCtx({ db, registry });
  const window = { from: NOW - 5000, to: NOW, limit: 10 };

  const result = insights(ctx, 'audit.export', window);
  assert.equal(result.asOf, NOW);
  assert.equal(result.count, 4);
  const lines = result.csv.split('\r\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], 'id,at,actor,target,device,group,event,summary');
  assert.match(lines[1], /^4,.*grp-ops,,grp-ops,group\.updated,' =1\+1\t$/);
  assert.ok(lines[2].includes('"line1\nline2"'));
  assert.ok(!result.csv.includes('\u0000'));
  assert.ok(!result.csv.includes('\u0007'));
  assert.equal(
    lines[3],
    `2,${NOW - 3000},${ACTOR_B},'=SUM(A1:A2),,,'@cmd,'+danger`,
  );
  assert.ok(lines[4].includes('"normal, ""quoted"" café"'));
  assert.ok(lines[4].includes(',dev-1,grp-ops,'));
  assert.ok(!result.csv.includes(',=SUM'));
  assert.ok(!result.csv.includes(',+danger'));
  assert.ok(!result.csv.includes(',@cmd'));

  const byDevice = insights(ctx, 'audit.export', { ...window, device: 'dev-1' });
  assert.equal(byDevice.count, 1);
  assert.ok(byDevice.csv.includes('café'));
  assert.ok(!byDevice.csv.includes('+danger'));
  assert.ok(!byDevice.csv.includes('secret other org'));

  const byGroup = insights(ctx, 'audit.export', { ...window, group: 'grp-ops' });
  assert.equal(byGroup.count, 2);
  assert.ok(byGroup.csv.includes('"line1\nline2"') === false);
  assert.ok(byGroup.csv.includes("' =1+1"));
  assert.ok(byGroup.csv.includes('café'));

  const byEvent = insights(ctx, 'audit.export', {
    ...window, event: 'device.updated',
  });
  assert.equal(byEvent.count, 1);
  assert.ok(byEvent.csv.includes('"line1\nline2"'));

  const mismatch = insights(ctx, 'audit.export', {
    ...window, device: 'dev-1', group: 'grp-fin',
  });
  assert.equal(mismatch.count, 0);
  assert.equal(mismatch.csv, 'id,at,actor,target,device,group,event,summary');

  const emptyDb = new DatabaseSync(':memory:');
  const empty = insights(makeCtx({ db: emptyDb }), 'audit.export', window);
  assert.deepEqual(empty, {
    csv: 'id,at,actor,target,device,group,event,summary',
    asOf: NOW,
    count: 0,
  });
});

test('analytics.read aggregates version, relay, sessions and departments truthfully', () => {
  const db = makeDb();
  createTelemetryTables(db);
  setTelemetry(db, 'dev-1', { route: 'relay', rttMs: 20 });
  setTelemetry(db, 'dev-2', { route: 'relay', rttMs: 40 });
  setTelemetry(db, 'dev-3', { route: 'direct', rttMs: 10 });
  setTelemetry(db, 'dev-4', { route: null, rttMs: null });
  const pages = [[
    makeDevice('dev-1', {
      group: { id: 'grp-ops', label: 'Operations' },
      versionTarget: { state: 'met', target: 5 },
    }),
    makeDevice('dev-2', {
      group: { id: 'grp-ops', label: 'Operations' },
      versionTarget: { state: 'below', target: 5 },
    }),
  ], [
    makeDevice('dev-3', {
      group: { id: 'grp-fin', label: 'Finance' },
      versionTarget: { state: 'unknown', target: null },
    }),
    makeDevice('dev-4', {
      versionTarget: { state: 'unconfigured', target: null },
    }),
  ]];
  const registry = pageRegistry(pages, {
    sessionStats: () => ({ groups: 2, participants: 7 }),
  });
  const ctx = makeCtx({ db, registry });
  const result = insights(ctx, 'analytics.read', {});
  assert.deepEqual(result, {
    asOf: NOW,
    version: { met: 1, total: 4, unknown: 1 },
    relay: { meanMs: 30, samples: 2 },
    sessions: { groups: 2, participants: 7 },
    departments: [
      { id: 'grp-fin', label: 'Finance', normal: 1, total: 1, unknown: 0 },
      { id: 'grp-ops', label: 'Operations', normal: 2, total: 2, unknown: 0 },
    ],
    stale: false,
  });
  assert.equal(registry.calls.length, 2);
  assert.equal(registry.calls[0].limit, '100');
  assert.equal(registry.calls[0].hasCursor, false);
  assert.equal(registry.calls[1].limit, '100');
  assert.equal(registry.calls[1].hasCursor, true);
  assert.equal(registry.calls[1].cursor, 'p1');
  assert.deepEqual(registry.statsCalls, [MEMBER]);
});

test('analytics.read keeps unknown and stale data distinct from real zeroes', () => {
  const db = makeDb();
  createTelemetryTables(db);
  setTelemetry(db, 'dev-1', {
    observedAt: NOW - 10 * 60 * 1000,
    route: 'relay',
    rttMs: 50,
  });
  setTelemetry(db, 'dev-2', { route: 'relay', rttMs: 25, error: 'disk-low' });
  setTelemetry(db, 'dev-3', { route: 'relay', rttMs: 15 });
  const pages = [[
    makeDevice('dev-1', {
      group: { id: 'grp-ops', label: 'Operations' },
      omitReportState: true,
      omitVersionTarget: true,
    }),
    makeDevice('dev-2', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'unknown',
      versionTarget: { state: 'unknown', target: null },
    }),
    makeDevice('dev-3', {
      reportSuspended: true,
      versionTarget: { state: 'met', target: 1 },
    }),
  ]];
  const registry = pageRegistry(pages, {
    consoleDevice: (member, id) => {
      if (id === 'dev-3') throw new RequestError(404, 'not-found');
      return consoleRecord(id);
    },
  });
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});
  assert.deepEqual(result, {
    asOf: NOW,
    version: { met: 1, total: 3, unknown: 2 },
    relay: { meanMs: null, samples: 0 },
    sessions: { groups: null, participants: null },
    departments: [
      { id: 'grp-ops', label: 'Operations', normal: 0, total: 2, unknown: 2 },
    ],
    stale: true,
  });
  assert.deepEqual(registry.statsCalls, []);

  const emptyDb = makeDb();
  const emptyRegistry = pageRegistry([[]], {
    sessionStats: () => ({ sessions: { groups: 1, participants: 3 } }),
  });
  const empty = insights(makeCtx({ db: emptyDb, registry: emptyRegistry }), 'analytics.read', {});
  assert.deepEqual(empty, {
    asOf: NOW,
    version: { met: 0, total: 0, unknown: 0 },
    relay: { meanMs: null, samples: 0 },
    sessions: { groups: 1, participants: 3 },
    departments: [],
    stale: false,
  });

  const failedStats = pageRegistry([[]], {
    sessionStats: () => {
      throw new RequestError(503, 'unavailable');
    },
  });
  const failed = insights(
    makeCtx({ db: makeDb(), registry: failedStats }),
    'analytics.read',
    {},
  );
  assert.deepEqual(failed.sessions, { groups: null, participants: null });
  assert.equal(failed.stale, true);
});

test('analytics.read rejects bad payloads, forbidden callers and source errors', () => {
  const db = makeDb();
  assertRequestError(
    () => insights(makeCtx({ db }), 'analytics.read', { extra: true }),
    400,
    'invalid-payload',
  );
  assertRequestError(
    () => insights(makeCtx({ db }), 'analytics.read', null),
    400,
    'invalid-payload',
  );
  assertRequestError(
    () => insights(makeCtx({ db, now: 1.5 }), 'analytics.read', {}),
    400,
    'invalid-time',
  );
  assertRequestError(
    () => insights(makeCtx({ db, admin: false }), 'analytics.read', {}),
    403,
    'forbidden',
  );

  const wrongScope = pageRegistry([[]], { scopeRevision: 'other' });
  assertRequestError(
    () => insights(makeCtx({ db, registry: wrongScope }), 'analytics.read', {}),
    409,
    'stale-scope',
  );
  const denied = pageRegistry([[]], {
    listError: { status: 403, code: 'forbidden' },
  });
  assertRequestError(
    () => insights(makeCtx({ db, registry: denied }), 'analytics.read', {}),
    403,
    'forbidden',
  );
  assertRequestError(
    () => insights(makeCtx({ db, registry: {} }), 'analytics.read', {}),
    503,
    'unavailable',
  );
  assertRequestError(
    () => insights(makeCtx({ db: undefined, registry: pageRegistry([[]]) }),
      'analytics.read', {}),
    503,
    'unavailable',
  );
  const malformed = pageRegistry([[{ id: '' }]]);
  assertRequestError(
    () => insights(makeCtx({ db, registry: malformed }), 'analytics.read', {}),
    503,
    'unavailable',
  );

  let calls = 0;
  const freshCtx = makeCtx({
    db: makeDb(),
    registry: pageRegistry([[]]),
    requireAdmin: () => {
      calls += 1;
      if (calls > 1) throw new RequestError(403, 'forbidden');
    },
  });
  assertRequestError(
    () => insights(freshCtx, 'analytics.read', {}),
    403,
    'forbidden',
  );
  assert.equal(calls, 2);
});
