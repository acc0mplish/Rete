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

function indexById(rows) {
  return Object.fromEntries(rows.map(row => [row.id, row]));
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
    site: options.site ?? { id: 'site-1', label: 'HQ' },
    lastReportAt: options.reportState === 'normal' || !Object.hasOwn(options, 'reportState')
      ? new Date(NOW).toISOString()
      : null,
  };
  if (options.omitSite === true) delete device.site;
  if (options.department !== undefined) device.department = options.department;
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
      const collection = options.collections?.[index];
      return {
        items,
        scopeRevision: options.scopeRevision ?? SCOPE,
        nextCursor: index + 1 < pages.length ? `p${index + 1}` : null,
        ...(collection !== undefined ? { collection } : {}),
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
    total: 4,
    events: [
      { event: 'device.removed', count: 1 },
      { event: 'group.updated', count: 1 },
      { event: 'shell.settings.save', count: 1 },
      { event: 'telemetry.permissions.requested', count: 1 },
    ],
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
  assert.equal(second.total, 4);
  assert.deepEqual(second.events, first.events);

  const byDevice = insights(ctx, 'audit.list', { ...window, limit: 10, device: 'dev-1' });
  assert.deepEqual(byDevice.items.map(item => item.id), [2]);
  assert.equal(byDevice.total, 1);
  assert.deepEqual(byDevice.events, [
    { event: 'telemetry.permissions.requested', count: 1 },
  ]);
  const ghost = insights(ctx, 'audit.list', { ...window, limit: 10, device: 'dev-ghost' });
  assert.deepEqual(ghost.items, []);
  assert.equal(ghost.total, 0);
  assert.deepEqual(ghost.events, []);
  const byGroup = insights(ctx, 'audit.list', { ...window, limit: 10, group: 'grp-ops' });
  assert.deepEqual(byGroup.items.map(item => item.id), [3, 2]);
  assert.equal(byGroup.total, 2);
  assert.deepEqual(byGroup.events, [
    { event: 'group.updated', count: 1 },
    { event: 'telemetry.permissions.requested', count: 1 },
  ]);
  const emptyGroup = insights(ctx, 'audit.list', { ...window, limit: 10, group: 'grp-fin' });
  assert.deepEqual(emptyGroup.items, []);
  assert.equal(emptyGroup.total, 0);
  assert.deepEqual(emptyGroup.events, []);
  const mismatched = insights(ctx, 'audit.list', {
    ...window, limit: 10, device: 'dev-1', group: 'grp-fin',
  });
  assert.deepEqual(mismatched.items, []);
  assert.equal(mismatched.total, 0);
  assert.deepEqual(mismatched.events, []);
  const byEvent = insights(ctx, 'audit.list', {
    ...window, limit: 10, event: 'shell.settings.save',
  });
  assert.deepEqual(byEvent.items.map(item => item.id), [4]);
  assert.equal(byEvent.total, 1);
  assert.deepEqual(byEvent.events, [{ event: 'shell.settings.save', count: 1 }]);
  const inclusive = insights(ctx, 'audit.list', {
    from: NOW - 3000, to: NOW - 2000, limit: 10,
  });
  assert.deepEqual(inclusive.items.map(item => item.id), [4, 3]);
  assert.equal(inclusive.total, 2);
  assert.deepEqual(inclusive.events, [
    { event: 'group.updated', count: 1 },
    { event: 'shell.settings.save', count: 1 },
  ]);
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
  assert.equal(result.total, 4);
  assert.equal(result.truncated, false);
  const lines = result.csv.split('\r\n');
  assert.equal(lines.length, 5);
  assert.equal(lines[0], 'id,at,actor,target,device,group,event,summary');
  assert.match(lines[1], /^4,.*grp-ops,,grp-ops,group\.updated,"' =1\+1\t"$/);
  assert.ok(lines[2].includes('"line1\nline2"'));
  assert.ok(!result.csv.includes('\u0000'));
  assert.ok(!result.csv.includes('\u0007'));
  assert.equal(
    lines[3],
    `2,${NOW - 3000},${ACTOR_B},'=SUM(A1:A2),,,'@cmd,'+danger`,
  );
  assert.ok(lines[4].includes('"normal, ""quoted"" café"'));
  assert.ok(lines[4].includes(',dev-1,dev-1,grp-ops,'));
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

  const limited = insights(ctx, 'audit.export', { ...window, limit: 2 });
  assert.equal(limited.count, 2);
  assert.equal(limited.total, 4);
  assert.equal(limited.truncated, true);
  assert.equal(limited.csv.split('\r\n').length, 3);

  const emptyDb = new DatabaseSync(':memory:');
  const empty = insights(makeCtx({ db: emptyDb }), 'audit.export', window);
  assert.deepEqual(empty, {
    csv: 'id,at,actor,target,device,group,event,summary',
    asOf: NOW,
    count: 0,
    total: 0,
    truncated: false,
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
    version: { met: 1, total: 2, unknown: 2 },
    relay: { meanMs: 30, samples: 2 },
    sessions: { groups: 2, participants: 7, guests: null },
    departments: [
      { id: 'grp-ops', label: 'Operations', normal: 2, total: 2, unknown: 0, overdue: 0 },
      { id: 'grp-fin', label: 'Finance', normal: 1, total: 1, unknown: 0, overdue: 0 },
      { id: 'unassigned', label: 'Unassigned', normal: 1, total: 1, unknown: 0, overdue: 0 },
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
    version: { met: 0, total: 0, unknown: 3 },
    relay: { meanMs: null, samples: 0 },
    sessions: { groups: null, participants: null, guests: null },
    departments: [
      { id: 'grp-ops', label: 'Operations', normal: 0, total: 2, unknown: 2, overdue: 0 },
      { id: 'unassigned', label: 'Unassigned', normal: 0, total: 1, unknown: 1, overdue: 0 },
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
    sessions: { groups: 1, participants: 3, guests: null },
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
  assert.deepEqual(failed.sessions, {
    groups: null, participants: null, guests: null,
  });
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

test('audit aggregates total and events across all filters ignoring before cursor', () => {
  const db = makeDb();
  insertAudit(db, {
    id: 1, at: NOW - 5000, actor: ACTOR_A, target: 'dev-1',
    event: 'device.sync', summary: 's1',
  });
  insertAudit(db, {
    id: 2, at: NOW - 4000, actor: ACTOR_A, target: 'dev-1',
    event: 'device.sync', summary: 's2',
  });
  insertAudit(db, {
    id: 3, at: NOW - 3000, actor: ACTOR_A, target: 'dev-2',
    event: 'device.sync', summary: 's3',
  });
  insertAudit(db, {
    id: 4, at: NOW - 2000, actor: ACTOR_B, target: 'grp-ops',
    event: 'group.updated', summary: 's4',
  });
  insertAudit(db, {
    id: 5, at: NOW - 1000, actor: ACTOR_B, target: 'dev-1',
    event: 'device.updated', summary: 's5',
  });
  insertAudit(db, {
    id: 6, at: NOW - 500, actor: ACTOR_B, target: 'dev-1',
    event: 'device.sync', summary: 'other org', org: 'org-other',
  });
  const registry = pageRegistry([[
    makeDevice('dev-1', { group: { id: 'grp-ops', label: 'Operations' } }),
    makeDevice('dev-2', { group: { id: 'grp-fin', label: 'Finance' } }),
  ]]);
  const ctx = makeCtx({ db, registry });
  const window = { from: NOW - 6000, to: NOW };

  const first = insights(ctx, 'audit.list', { ...window, limit: 2 });
  assert.deepEqual(first.items.map(item => item.id), [5, 4]);
  assert.equal(first.next, 4);
  assert.equal(first.total, 5);
  assert.deepEqual(first.events, [
    { event: 'device.sync', count: 3 },
    { event: 'device.updated', count: 1 },
    { event: 'group.updated', count: 1 },
  ]);

  const second = insights(ctx, 'audit.list', {
    ...window, limit: 2, before: first.next,
  });
  assert.deepEqual(second.items.map(item => item.id), [3, 2]);
  assert.equal(second.next, 2);
  assert.equal(second.total, 5);
  assert.deepEqual(second.events, first.events);

  const byEvent = insights(ctx, 'audit.list', {
    ...window, limit: 1, event: 'device.sync',
  });
  assert.equal(byEvent.total, 3);
  assert.deepEqual(byEvent.events, [{ event: 'device.sync', count: 3 }]);
  assert.deepEqual(byEvent.items.map(item => item.id), [3]);

  const byDevice = insights(ctx, 'audit.list', {
    ...window, limit: 1, device: 'dev-1',
  });
  assert.equal(byDevice.total, 3);
  assert.deepEqual(byDevice.events, [
    { event: 'device.sync', count: 2 },
    { event: 'device.updated', count: 1 },
  ]);

  const byGroup = insights(ctx, 'audit.list', {
    ...window, limit: 10, group: 'grp-ops',
  });
  assert.equal(byGroup.total, 4);
  assert.deepEqual(byGroup.events, [
    { event: 'device.sync', count: 2 },
    { event: 'device.updated', count: 1 },
    { event: 'group.updated', count: 1 },
  ]);

  const limited = insights(ctx, 'audit.export', { ...window, limit: 2 });
  assert.equal(limited.count, 2);
  assert.equal(limited.total, 5);
  assert.equal(limited.truncated, true);

  const filteredExport = insights(ctx, 'audit.export', {
    ...window, limit: 10, group: 'grp-ops',
  });
  assert.equal(filteredExport.count, 4);
  assert.equal(filteredExport.total, 4);
  assert.equal(filteredExport.truncated, false);

  const beforeExport = insights(ctx, 'audit.export', {
    ...window, limit: 10, before: 4,
  });
  assert.equal(beforeExport.count, 3);
  assert.equal(beforeExport.total, 5);
  assert.equal(beforeExport.truncated, true);

  const noShape = insights(
    makeCtx({ db: new DatabaseSync(':memory:') }),
    'audit.list',
    { ...window, limit: 10 },
  );
  assert.deepEqual(noShape, {
    items: [],
    next: null,
    total: 0,
    events: [],
    asOf: NOW,
  });
});

test('analytics.read scores version denominators and department report states', () => {
  const db = makeDb();
  createTelemetryTables(db);
  const pages = [[
    makeDevice('dev-1', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-2', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'below', target: 10 },
    }),
    makeDevice('dev-3', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'unconfigured', target: null },
    }),
    makeDevice('dev-4', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'delayed',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-5', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'long-unreported',
      versionTarget: { state: 'met', target: 10 },
    }),
  ], [
    makeDevice('dev-6', {
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'never-reported',
      versionTarget: { state: 'below', target: 10 },
    }),
    makeDevice('dev-7', {
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'pending',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-8', {
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'normal',
      reportSuspended: true,
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-9', {
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'normal',
      versionTarget: { state: 'unknown', target: null },
    }),
  ], [
    makeDevice('dev-10', {
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-11', {
      reportState: 'unsupported',
      versionTarget: { state: 'below', target: 10 },
    }),
    makeDevice('dev-12', {
      reportState: 'normal',
      versionTarget: { state: 'below', target: 10 },
    }),
  ]];
  for (let index = 1; index <= 12; index += 1) {
    setTelemetry(db, `dev-${index}`, { route: null, rttMs: null });
  }
  const registry = pageRegistry(pages, {
    sessionStats: () => ({ groups: 2, participants: 9, guests: 5 }),
  });
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});

  assert.deepEqual(result.version, { met: 2, total: 4, unknown: 8 });
  assert.deepEqual(result.relay, { meanMs: null, samples: 0 });
  assert.deepEqual(result.sessions, { groups: 2, participants: 9, guests: 5 });
  assert.deepEqual(result.departments, [
    { id: 'grp-ops', label: 'Operations', normal: 3, total: 5, unknown: 0, overdue: 2 },
    { id: 'grp-fin', label: 'Finance', normal: 1, total: 4, unknown: 3, overdue: 0 },
    { id: 'unassigned', label: 'Unassigned', normal: 2, total: 3, unknown: 1, overdue: 0 },
  ]);
  assert.equal(result.stale, true);
});

test('analytics.read does not count unevaluable enrolled devices as zero-percent coverage', () => {
  const db = makeDb();
  createTelemetryTables(db);
  setTelemetry(db, 'dev-1', { route: null, rttMs: null });
  setTelemetry(db, 'dev-2', { route: null, rttMs: null });
  const registry = pageRegistry([[
    makeDevice('dev-1', {
      group: { id: 'grp-ops', label: 'Operations' },
      versionTarget: { state: 'unconfigured', target: null },
    }),
    makeDevice('dev-2', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'long-unreported',
      versionTarget: { state: 'met', target: 10 },
    }),
  ]]);
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});

  assert.deepEqual(result.version, { met: 0, total: 0, unknown: 2 });
  assert.deepEqual(result.departments, [
    { id: 'grp-ops', label: 'Operations', normal: 1, total: 2, unknown: 0, overdue: 1 },
  ]);
  assert.equal(result.stale, true);
});

test('analytics.read reports verified guest counts and null when absent', () => {
  const db = makeDb();
  const nested = pageRegistry([[]], {
    sessionStats: () => ({ sessions: { groups: 1, participants: 4, guests: 2 } }),
  });
  const nestedResult = insights(makeCtx({ db, registry: nested }), 'analytics.read', {});
  assert.deepEqual(nestedResult.sessions, { groups: 1, participants: 4, guests: 2 });

  const zero = pageRegistry([[]], {
    sessionStats: () => ({ groups: 0, participants: 0, guests: 0 }),
  });
  const zeroResult = insights(makeCtx({ db, registry: zero }), 'analytics.read', {});
  assert.deepEqual(zeroResult.sessions, { groups: 0, participants: 0, guests: 0 });
});

test('audit.list paginates shuffled ids and tied timestamps across multiple pages', () => {
  const db = makeDb();
  const entries = [
    { id: 4, at: NOW - 1000, event: 'event.a' },
    { id: 9, at: NOW - 2000, event: 'event.b' },
    { id: 2, at: NOW - 2000, event: 'event.a' },
    { id: 7, at: NOW - 3000, event: 'event.b' },
    { id: 5, at: NOW - 3000, event: 'event.a' },
    { id: 6, at: NOW - 4000, event: 'event.b' },
    { id: 10, at: NOW - 5000, event: 'event.a' },
  ];
  for (const entry of entries) {
    insertAudit(db, {
      ...entry,
      actor: ACTOR_A,
      target: 'dev-1',
      summary: `row ${entry.id}`,
    });
  }
  insertAudit(db, {
    id: 100, at: NOW - 1500, actor: ACTOR_B, target: 'dev-1',
    event: 'event.other', summary: 'other org', org: 'org-other',
  });
  const registry = pageRegistry([[makeDevice('dev-1')]]);
  const ctx = makeCtx({ db, registry });
  const window = { from: NOW - 6000, to: NOW };
  const expectedEvents = [
    { event: 'event.a', count: 4 },
    { event: 'event.b', count: 3 },
  ];

  const seen = [];
  let before;
  let pages = 0;
  for (;;) {
    const payload = { ...window, limit: 3 };
    if (before !== undefined) payload.before = before;
    const page = insights(ctx, 'audit.list', payload);
    assert.equal(page.total, 7);
    assert.deepEqual(page.events, expectedEvents);
    seen.push(...page.items.map(item => item.id));
    pages += 1;
    if (page.next === null) break;
    before = page.next;
    assert.ok(pages < 5);
  }
  assert.equal(pages, 3);
  assert.deepEqual(seen, [4, 9, 2, 7, 5, 6, 10]);
  assert.equal(new Set(seen).size, 7);

  const legacy = insights(ctx, 'audit.list', {
    ...window, limit: 10, before: NOW - 3500,
  });
  assert.deepEqual(legacy.items.map(item => item.id), [6, 10]);
  assert.equal(legacy.total, 7);
  assert.deepEqual(legacy.events, expectedEvents);
});

test('audit cursors fail strictly when missing or from another organization', () => {
  const db = makeDb();
  insertAudit(db, {
    id: 1, at: NOW - 3000, actor: ACTOR_A, target: 'dev-1',
    event: 'test.event', summary: 'one',
  });
  insertAudit(db, {
    id: 100, at: NOW - 2000, actor: ACTOR_B, target: 'dev-1',
    event: 'test.event', summary: 'other org', org: 'org-other',
  });
  const registry = pageRegistry([[makeDevice('dev-1')]]);
  const ctx = makeCtx({ db, registry });
  const payload = { from: NOW - 6000, to: NOW, limit: 10 };

  assertRequestError(
    () => insights(ctx, 'audit.list', { ...payload, before: 999 }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.list', { ...payload, before: 100 }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.export', { ...payload, before: 999 }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.list', {
      ...payload, device: 'dev-1', before: 100,
    }),
    409,
    'stale-cursor',
  );
});

test('audit beforeKind id anchors large positive ids strictly and keeps legacy fallbacks', () => {
  const db = makeDb();
  const largeId = 1_500_000_000_000;
  insertAudit(db, {
    id: largeId, at: NOW - 3000, actor: ACTOR_A, target: 'dev-1',
    event: 'event.anchor', summary: 'anchor',
  });
  insertAudit(db, {
    id: 4, at: NOW - 3000, actor: ACTOR_A, target: 'dev-1',
    event: 'event.same', summary: 'same time',
  });
  insertAudit(db, {
    id: 2, at: NOW - 4000, actor: ACTOR_A, target: 'dev-1',
    event: 'event.older', summary: 'older',
  });
  insertAudit(db, {
    id: 3, at: NOW - 2000, actor: ACTOR_A, target: 'dev-1',
    event: 'event.newer', summary: 'newer',
  });
  insertAudit(db, {
    id: largeId + 1, at: NOW - 2500, actor: ACTOR_B, target: 'dev-1',
    event: 'event.other', summary: 'other org', org: 'org-other',
  });
  const registry = pageRegistry([[
    makeDevice('dev-1'),
    makeDevice('dev-2'),
  ]]);
  const ctx = makeCtx({ db, registry });
  const window = { from: NOW - 6000, to: NOW, limit: 10 };
  const expectedEvents = [
    { event: 'event.anchor', count: 1 },
    { event: 'event.newer', count: 1 },
    { event: 'event.older', count: 1 },
    { event: 'event.same', count: 1 },
  ];

  const anchored = insights(ctx, 'audit.list', {
    ...window, before: largeId, beforeKind: 'id',
  });
  assert.deepEqual(anchored.items.map(item => item.id), [4, 2]);
  assert.equal(anchored.next, null);
  assert.equal(anchored.total, 4);
  assert.deepEqual(anchored.events, expectedEvents);

  const exported = insights(ctx, 'audit.export', {
    ...window, before: largeId, beforeKind: 'id',
  });
  assert.equal(exported.count, 2);
  assert.equal(exported.total, 4);
  assert.equal(exported.truncated, true);
  assert.ok(exported.csv.includes('event.same'));
  assert.ok(exported.csv.includes('event.older'));
  assert.ok(!exported.csv.includes('event.newer'));

  assertRequestError(
    () => insights(ctx, 'audit.list', {
      ...window, before: largeId + 100, beforeKind: 'id',
    }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.list', {
      ...window, before: largeId + 1, beforeKind: 'id',
    }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.list', {
      ...window, before: largeId, beforeKind: 'id', event: 'event.older',
    }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.list', {
      ...window, before: largeId, beforeKind: 'id', device: 'dev-2',
    }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.list', {
      ...window, before: largeId, beforeKind: 'id', group: 'grp-missing',
    }),
    409,
    'stale-cursor',
  );
  assertRequestError(
    () => insights(ctx, 'audit.export', {
      ...window, before: largeId + 100, beforeKind: 'id',
    }),
    409,
    'stale-cursor',
  );

  for (const payload of [
    { ...window, before: largeId, beforeKind: 'timestamp' },
    { ...window, before: largeId, beforeKind: 'ID' },
    { ...window, before: largeId, beforeKind: '' },
    { ...window, before: largeId, beforeKind: null },
    { ...window, beforeKind: 'id' },
  ]) {
    assertRequestError(
      () => insights(ctx, 'audit.list', payload),
      400,
      'invalid-payload',
    );
  }
  assertRequestError(
    () => insights(ctx, 'audit.export', {
      ...window, before: largeId, beforeKind: 'timestamp',
    }),
    400,
    'invalid-payload',
  );

  const legacyDate = insights(ctx, 'audit.list', {
    ...window, before: NOW - 3500,
  });
  assert.deepEqual(legacyDate.items.map(item => item.id), [2]);
  assert.equal(legacyDate.total, 4);
  assert.deepEqual(legacyDate.events, expectedEvents);

  const legacyNumericAnchor = insights(ctx, 'audit.list', {
    ...window, before: largeId,
  });
  assert.deepEqual(legacyNumericAnchor.items.map(item => item.id), [4, 2]);

  const legacyUnspecified = insights(ctx, 'audit.list', {
    ...window, before: largeId + 100,
  });
  assert.deepEqual(legacyUnspecified.items, []);
  assert.equal(legacyUnspecified.total, 4);
});

test('analytics.read maps page collection outages onto sites and drops stale reports', () => {
  const db = makeDb();
  createTelemetryTables(db);
  setTelemetry(db, 'dev-1', { route: 'relay', rttMs: 10 });
  setTelemetry(db, 'dev-2', { route: 'relay', rttMs: 20 });
  setTelemetry(db, 'dev-3', { route: 'relay', rttMs: 30 });
  setTelemetry(db, 'dev-4', { route: 'relay', rttMs: 40 });
  const pages = [[
    makeDevice('dev-1', {
      site: { id: 'site-1', label: 'HQ' },
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-2', {
      site: { id: 'site-2', label: 'Branch' },
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
  ], [
    makeDevice('dev-3', {
      site: { id: 'site-1', label: 'HQ' },
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'delayed',
      versionTarget: { state: 'below', target: 10 },
    }),
    makeDevice('dev-4', {
      site: { id: 'site-2', label: 'Branch' },
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'normal',
      versionTarget: { state: 'below', target: 10 },
    }),
  ]];
  const registry = pageRegistry(pages, {
    collections: [
      [],
      [{ site: { id: 'site-1', label: 'HQ' }, reason: 'unreachable' }],
    ],
  });
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});
  assert.deepEqual(result, {
    asOf: NOW,
    version: { met: 1, total: 2, unknown: 2 },
    relay: { meanMs: 30, samples: 2 },
    sessions: { groups: null, participants: null, guests: null },
    departments: [
      { id: 'grp-ops', label: 'Operations', normal: 1, total: 2, unknown: 1, overdue: 0 },
      { id: 'grp-fin', label: 'Finance', normal: 1, total: 2, unknown: 1, overdue: 0 },
    ],
    stale: true,
  });

  const unmatched = pageRegistry([[
    makeDevice('dev-5', {
      site: { id: 'site-2', label: 'Branch' },
      versionTarget: { state: 'met', target: 1 },
    }),
    makeDevice('dev-6', {
      omitSite: true,
      reportState: 'delayed',
      versionTarget: { state: 'below', target: 1 },
    }),
  ]], {
    collections: [[
      { site: { id: 'site-1', label: 'HQ' } },
      { site: { id: 'site-1', label: 'HQ' } },
    ]],
  });
  const unmatchedResult = insights(
    makeCtx({ db, registry: unmatched }),
    'analytics.read',
    {},
  );
  assert.deepEqual(unmatchedResult.version, { met: 1, total: 1, unknown: 1 });
  assert.deepEqual(unmatchedResult.departments, [
    { id: 'unassigned', label: 'Unassigned', normal: 1, total: 2, unknown: 0, overdue: 1 },
  ]);
  assert.equal(unmatchedResult.stale, true);
});

test('analytics.read rejects malformed collection outage data', () => {
  const db = makeDb();
  const malformedCollections = [
    null,
    'site-1',
    [null],
    [{ site: null }],
    [{ site: { id: '' } }],
    [{ site: 'site-1' }],
    { outages: 'site-1' },
    { outages: [null] },
    { outages: [{ site: null }] },
    { outages: [{ site: { id: '' } }] },
  ];
  for (const collection of malformedCollections) {
    const registry = pageRegistry([[]], { collections: [collection] });
    assertRequestError(
      () => insights(makeCtx({ db, registry }), 'analytics.read', {}),
      503,
      'unavailable',
    );
  }
  const secondPageMalformed = pageRegistry([[], []], {
    collections: [[], [{ site: 'site-1' }]],
  });
  assertRequestError(
    () => insights(makeCtx({ db, registry: secondPageMalformed }), 'analytics.read', {}),
    503,
    'unavailable',
  );
});

test('analytics.read accepts production array collections for healthy and outage pages', () => {
  const db = makeDb();
  createTelemetryTables(db);
  setTelemetry(db, 'dev-1', { route: 'relay', rttMs: 10 });
  setTelemetry(db, 'dev-2', { route: 'relay', rttMs: 20 });
  setTelemetry(db, 'dev-3', { route: 'relay', rttMs: 30 });
  const devices = [
    makeDevice('dev-1', {
      site: { id: 'site-1', label: 'HQ' },
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-2', {
      site: { id: 'site-2', label: 'Branch' },
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-3', {
      site: { id: 'site-2', label: 'Branch' },
      group: { id: 'grp-fin', label: 'Finance' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
  ];
  const healthyRegistry = pageRegistry(
    devices.map(device => [device]),
    { collections: [[], [], []] },
  );
  const healthy = insights(
    makeCtx({ db, registry: healthyRegistry }),
    'analytics.read',
    {},
  );
  assert.deepEqual(healthy, {
    asOf: NOW,
    version: { met: 3, total: 3, unknown: 0 },
    relay: { meanMs: 20, samples: 3 },
    sessions: { groups: null, participants: null, guests: null },
    departments: [
      { id: 'grp-ops', label: 'Operations', normal: 2, total: 2, unknown: 0, overdue: 0 },
      { id: 'grp-fin', label: 'Finance', normal: 1, total: 1, unknown: 0, overdue: 0 },
    ],
    stale: false,
  });
  assert.equal(healthyRegistry.calls.length, 3);
  assert.equal(healthyRegistry.calls[0].hasCursor, false);
  assert.equal(healthyRegistry.calls[1].cursor, 'p1');
  assert.equal(healthyRegistry.calls[2].cursor, 'p2');

  const outageRegistry = pageRegistry(
    devices.map(device => [device]),
    {
      collections: [
        [],
        [],
        [{ site: { id: 'site-2', label: 'Branch' }, reason: 'unreachable' }],
      ],
    },
  );
  const outage = insights(
    makeCtx({ db, registry: outageRegistry }),
    'analytics.read',
    {},
  );
  assert.deepEqual(outage, {
    asOf: NOW,
    version: { met: 1, total: 1, unknown: 2 },
    relay: { meanMs: 10, samples: 1 },
    sessions: { groups: null, participants: null, guests: null },
    departments: [
      { id: 'grp-ops', label: 'Operations', normal: 1, total: 2, unknown: 1, overdue: 0 },
      { id: 'grp-fin', label: 'Finance', normal: 0, total: 1, unknown: 1, overdue: 0 },
    ],
    stale: true,
  });
  assert.equal(outageRegistry.calls.length, 3);
  assert.equal(outageRegistry.calls[0].hasCursor, false);
  assert.equal(outageRegistry.calls[1].cursor, 'p1');
  assert.equal(outageRegistry.calls[2].cursor, 'p2');
  // Outage on page three must invalidate site-2 devices seen on earlier pages;
  // no first-page summary (including healthy dev-2) may survive stale.
  assert.notDeepEqual(outage.version, healthy.version);
  assert.notDeepEqual(outage.relay, healthy.relay);
  assert.notDeepEqual(outage.departments, healthy.departments);
  assert.equal(outage.departments[0].normal, 1);
  assert.equal(outage.departments[0].unknown, 1);
  assert.equal(outage.relay.samples, 1);
});

test('group-scoped audit includes policy publish and rollback by stored group without target collisions', () => {
  const db = makeDb();
  insertAudit(db, {
    id: 1, at: NOW - 9000, actor: ACTOR_A, target: 'dev-1',
    event: 'device.updated', summary: 'legacy row',
  });
  const registry = pageRegistry([[
    makeDevice('dev-1', { group: { id: 'grp-ops', label: 'Operations' } }),
    makeDevice('dev-2', { group: { id: 'grp-fin', label: 'Finance' } }),
  ]]);
  const ctx = makeCtx({ db, registry });
  const window = { from: NOW - 10_000, to: NOW, limit: 10 };

  const legacy = insights(ctx, 'audit.list', { ...window, group: 'grp-ops' });
  assert.deepEqual(legacy.items.map(item => item.id), [1]);

  db.exec('ALTER TABLE console_audit ADD COLUMN group_id TEXT');
  const insertScoped = (entry) => {
    db.prepare(`
      INSERT INTO console_audit (id, org, actor, at, event, target, summary, group_id)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      entry.id, entry.org ?? ORG, entry.actor ?? ACTOR_A, entry.at,
      entry.event, entry.target, entry.summary, entry.group_id ?? null,
    );
  };
  insertScoped({
    id: 2, at: NOW - 8000, event: 'policy.publish', target: 'policy-a',
    summary: 'published version 1', group_id: 'grp-ops',
  });
  insertScoped({
    id: 3, at: NOW - 7000, event: 'policy.rollback', target: 'policy-a',
    summary: 'restored version 1', group_id: 'grp-ops',
  });
  insertScoped({
    id: 4, at: NOW - 6000, event: 'policy.publish', target: 'policy-fin',
    summary: 'other group policy', group_id: 'grp-fin',
  });
  insertScoped({
    id: 5, at: NOW - 5000, event: 'policy.publish', target: 'policy-global',
    summary: 'global policy',
  });
  insertScoped({
    id: 6, at: NOW - 4000, event: 'policy.publish', target: 'dev-1',
    summary: 'policy id collides with ops device', group_id: 'grp-fin',
  });
  insertScoped({
    id: 7, at: NOW - 3000, event: 'policy.publish', target: 'grp-ops',
    summary: 'policy id collides with ops group', group_id: 'grp-fin',
  });
  insertScoped({
    id: 8, at: NOW - 2000, event: 'device.updated', target: 'dev-1',
    summary: 'legacy device event without group',
  });
  insertScoped({
    id: 9, at: NOW - 1000, event: 'policy.publish', target: 'policy-a',
    summary: 'other org policy', group_id: 'grp-ops', org: 'org-other',
  });

  const all = insights(ctx, 'audit.list', window);
  assert.deepEqual(all.items.map(item => item.id), [8, 7, 6, 5, 4, 3, 2, 1]);
  assert.equal(all.total, 8);

  const ops = insights(ctx, 'audit.list', { ...window, group: 'grp-ops' });
  assert.deepEqual(ops.items.map(item => item.id), [8, 3, 2, 1]);
  assert.equal(ops.total, 4);
  assert.deepEqual(ops.items.find(item => item.id === 2), {
    id: 2, at: NOW - 8000, actor: ACTOR_A, target: 'policy-a',
    device: null, group: 'grp-ops', event: 'policy.publish',
    summary: 'published version 1',
  });
  assert.deepEqual(ops.items.find(item => item.id === 3), {
    id: 3, at: NOW - 7000, actor: ACTOR_A, target: 'policy-a',
    device: null, group: 'grp-ops', event: 'policy.rollback',
    summary: 'restored version 1',
  });
  assert.deepEqual(ops.events, [
    { event: 'device.updated', count: 2 },
    { event: 'policy.publish', count: 1 },
    { event: 'policy.rollback', count: 1 },
  ]);

  const fin = insights(ctx, 'audit.list', { ...window, group: 'grp-fin' });
  assert.deepEqual(fin.items.map(item => item.id), [7, 6, 4]);
  assert.equal(fin.total, 3);

  const opsExport = insights(ctx, 'audit.export', { ...window, group: 'grp-ops' });
  assert.equal(opsExport.count, 4);
  assert.equal(opsExport.total, 4);
  assert.equal(opsExport.truncated, false);
  const opsLines = opsExport.csv.split('\r\n');
  assert.equal(opsLines.length, 5);
  assert.ok(opsLines.includes(
    `2,${NOW - 8000},${ACTOR_A},policy-a,,grp-ops,policy.publish,published version 1`,
  ));
  assert.ok(opsLines.includes(
    `3,${NOW - 7000},${ACTOR_A},policy-a,,grp-ops,policy.rollback,restored version 1`,
  ));
  for (const excluded of [
    'other group policy',
    'global policy',
    'policy id collides with ops device',
    'policy id collides with ops group',
    'other org policy',
  ]) {
    assert.ok(!opsExport.csv.includes(excluded));
  }

  const finExport = insights(ctx, 'audit.export', { ...window, group: 'grp-fin' });
  assert.equal(finExport.count, 3);
  assert.equal(finExport.total, 3);
  assert.ok(finExport.csv.includes('other group policy'));
  assert.ok(finExport.csv.includes('policy id collides with ops device'));
  assert.ok(finExport.csv.includes('policy id collides with ops group'));
  assert.ok(!finExport.csv.includes('published version 1'));
  assert.ok(!finExport.csv.includes('global policy'));
});

test('analytics.read aggregates mapped organization departments across paginated groups', () => {
  const db = makeDb();
  createTelemetryTables(db);
  const pages = [[
    makeDevice('dev-1', {
      group: { id: 'grp-ops', label: 'Operations' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
  ], [
    makeDevice('dev-2', {
      group: { id: 'grp-ops', label: 'Operations' },
      department: { id: 'dept-eng', label: 'Engineering' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-3', {
      group: { id: 'grp-fin', label: 'Finance' },
      department: { id: 'dept-support', label: 'Support' },
      reportState: 'delayed',
      versionTarget: { state: 'below', target: 10 },
    }),
  ], [
    makeDevice('dev-4', {
      group: { id: 'grp-fin', label: 'Finance' },
      department: { id: 'dept-eng', label: 'Engineering' },
      reportState: 'unknown',
      versionTarget: { state: 'unknown', target: null },
    }),
    makeDevice('dev-5', {
      group: { id: 'grp-product', label: 'Product' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
  ]];
  const registry = pageRegistry(pages);
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});

  assert.equal(Object.hasOwn(result, 'organizationDepartments'), true);
  assert.deepEqual(indexById(result.departments), {
    'grp-ops': {
      id: 'grp-ops', label: 'Operations', normal: 2, total: 2, unknown: 0, overdue: 0,
    },
    'grp-fin': {
      id: 'grp-fin', label: 'Finance', normal: 0, total: 2, unknown: 1, overdue: 1,
    },
    'grp-product': {
      id: 'grp-product', label: 'Product', normal: 1, total: 1, unknown: 0, overdue: 0,
    },
  });
  assert.deepEqual(indexById(result.organizationDepartments), {
    'dept-eng': {
      id: 'dept-eng', label: 'Engineering', normal: 1, total: 2, unknown: 1, overdue: 0,
    },
    'dept-support': {
      id: 'dept-support', label: 'Support', normal: 0, total: 1, unknown: 0, overdue: 1,
    },
    unassigned: {
      id: 'unassigned', label: 'Unassigned', normal: 2, total: 2, unknown: 0, overdue: 0,
    },
  });
  assert.equal(result.departments.length, 3);
  assert.equal(result.organizationDepartments.length, 3);
  assert.equal(result.stale, true);
  assert.equal(registry.calls.length, 3);
  assert.equal(registry.calls[0].hasCursor, false);
  assert.equal(registry.calls[1].cursor, 'p1');
  assert.equal(registry.calls[2].cursor, 'p2');
});

test('analytics.read omits organization departments when no device is mapped', () => {
  const db = makeDb();
  createTelemetryTables(db);
  const registry = pageRegistry([[
    makeDevice('dev-1', { group: { id: 'grp-ops', label: 'Operations' } }),
    makeDevice('dev-2', { group: { id: 'grp-ops', label: 'Operations' } }),
  ]]);
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});

  assert.equal(Object.hasOwn(result, 'organizationDepartments'), false);
  assert.deepEqual(indexById(result.departments), {
    'grp-ops': {
      id: 'grp-ops', label: 'Operations', normal: 2, total: 2, unknown: 0, overdue: 0,
    },
  });
});

test('analytics.read applies collection outages to mapped organization departments', () => {
  const db = makeDb();
  createTelemetryTables(db);
  const pages = [[
    makeDevice('dev-1', {
      site: { id: 'site-1', label: 'HQ' },
      group: { id: 'grp-ops', label: 'Operations' },
      department: { id: 'dept-eng', label: 'Engineering' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
    makeDevice('dev-2', {
      site: { id: 'site-2', label: 'Branch' },
      group: { id: 'grp-fin', label: 'Finance' },
      department: { id: 'dept-eng', label: 'Engineering' },
      reportState: 'delayed',
      versionTarget: { state: 'met', target: 10 },
    }),
  ], [
    makeDevice('dev-3', {
      site: { id: 'site-1', label: 'HQ' },
      group: { id: 'grp-ops', label: 'Operations' },
      department: { id: 'dept-support', label: 'Support' },
      reportState: 'delayed',
      versionTarget: { state: 'below', target: 10 },
    }),
    makeDevice('dev-4', {
      site: { id: 'site-2', label: 'Branch' },
      group: { id: 'grp-fin', label: 'Finance' },
      department: { id: 'dept-support', label: 'Support' },
      reportState: 'normal',
      versionTarget: { state: 'met', target: 10 },
    }),
  ]];
  const registry = pageRegistry(pages, {
    collections: [
      [],
      [{ site: { id: 'site-2', label: 'Branch' }, reason: 'unreachable' }],
    ],
  });
  const result = insights(makeCtx({ db, registry }), 'analytics.read', {});

  assert.deepEqual(indexById(result.organizationDepartments), {
    'dept-eng': {
      id: 'dept-eng', label: 'Engineering', normal: 1, total: 2, unknown: 1, overdue: 0,
    },
    'dept-support': {
      id: 'dept-support', label: 'Support', normal: 0, total: 2, unknown: 1, overdue: 1,
    },
  });
  assert.deepEqual(indexById(result.departments), {
    'grp-ops': {
      id: 'grp-ops', label: 'Operations', normal: 1, total: 2, unknown: 0, overdue: 1,
    },
    'grp-fin': {
      id: 'grp-fin', label: 'Finance', normal: 0, total: 2, unknown: 2, overdue: 0,
    },
  });
  assert.equal(result.organizationDepartments.length, 2);
  assert.equal(result.stale, true);
  assert.equal(registry.calls.length, 2);
  assert.equal(registry.calls[0].hasCursor, false);
  assert.equal(registry.calls[1].cursor, 'p1');
});
