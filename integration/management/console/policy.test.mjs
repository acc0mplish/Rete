import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '../server/http.mjs';
import { policy, desiredPolicies } from './policy.mjs';
import { readPolicyDeliveryState } from './policy-delivery-state.mjs';

const PREVIEW_TTL_MS = 5 * 60 * 1000;

const hex = (value) => createHash('sha256').update(String(value)).digest('hex');
const scope = (label) => hex(`scope:${label}`);
const sessionRev = (label) => hex(`session:${label}`).slice(0, 32);
const editVersion = (id, revision = 1) => hex(`edit:${id}:${revision}`);

const act = (ctx, action, payload) => policy(ctx, action, payload);
const pre = (ctx, payload) => act(ctx, 'policy.preview', payload);
const pub = (ctx, payload) => act(ctx, 'policy.publish', payload);
const preRollback = (ctx, payload) => act(ctx, 'policy.preview-rollback', payload);
const rollback = (ctx, payload) => act(ctx, 'policy.rollback', payload);

function makeDevice(id, overrides = {}) {
  return {
    id,
    name: `Device ${id}`,
    site: { id: 'site-1', label: 'Site 1' },
    group: { id: 'group-a', label: 'Group A' },
    reportState: 'normal',
    reportSuspended: false,
    editVersion: editVersion(id),
    ...overrides,
  };
}

function newPolicy(overrides = {}) {
  return {
    id: null,
    title: 'Terminal policy',
    module: 'terminal',
    action: 'deny',
    groupId: 'group-a',
    mode: 'enforce',
    enabled: true,
    version: 0,
    ...overrides,
  };
}

function makeEvidence(version, action, receivedAt, overrides = {}) {
  return {
    version,
    local: 'allow',
    effective: action,
    receivedAt: new Date(receivedAt).toISOString(),
    ...overrides,
  };
}

function cloneDevice(device) {
  return {
    ...device,
    site: device.site ? { ...device.site } : device.site,
    group: device.group ? { ...device.group } : device.group,
  };
}

function makeTargetRecord(device, overrides = {}) {
  return {
    id: device.id,
    site: device.site.id,
    generation: 1,
    binding: hex(`binding:${device.id}`),
    sequence: 1,
    groupId: device.group ? device.group.id : null,
    editVersion: device.editVersion,
    ...overrides,
  };
}

function targetMap(devices, overridesFor = () => ({})) {
  return new Map(
    devices.map((device) => [device.id, makeTargetRecord(device, overridesFor(device))]),
  );
}

function installTargets(h, records) {
  const calls = [];
  h.registry.consolePolicyTargets = (member, revision) => {
    calls.push({ member, revision });
    return typeof records === 'function' ? records(member, revision) : records;
  };
  return calls;
}

function installReader(h, read) {
  const calls = [];
  h.ctx.readPolicyDeliveryState = (args) => {
    calls.push(args);
    return read(args);
  };
  return calls;
}

function deliveryCounts(overrides = {}) {
  return {
    pending: 0,
    received: 0,
    applied: 0,
    rejected: 0,
    unverified: 0,
    ...overrides,
  };
}

function tableCount(db, table) {
  return Number(db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count);
}

function previewUsedAt(db, digest) {
  const row = db.prepare('SELECT used_at AS usedAt FROM console_policy_previews WHERE digest = ?').get(digest);
  return row ? row.usedAt : undefined;
}

function insertCeilingPolicy(h) {
  const now = h.ctx.now;
  const version = Number.MAX_SAFE_INTEGER;
  h.db.prepare(
    `INSERT INTO console_policies
       (organization_id, id, active_version, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?)`,
  ).run('org-1', 'ceiling-policy', version, now, now);
  h.db.prepare(
    `INSERT INTO console_policy_versions
       (organization_id, policy_id, version, title, module, action, group_id,
        mode, enabled, source, restored_from, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(
    'org-1',
    'ceiling-policy',
    version,
    'Ceiling',
    'terminal',
    'deny',
    'group-b',
    'enforce',
    0,
    'console',
    null,
    now,
    'member-1',
  );
}

function createDeliveryFixture() {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE console_device_policy_delivery (
      organization_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      binding TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      site TEXT NOT NULL,
      group_id TEXT,
      edit_version TEXT NOT NULL,
      content_json TEXT NOT NULL,
      issued_at INTEGER NOT NULL,
      expires_at INTEGER NOT NULL
    );
    CREATE TABLE console_device_policy_receipt (
      sequence_id INTEGER PRIMARY KEY AUTOINCREMENT,
      organization_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      binding TEXT NOT NULL,
      delivery_id TEXT NOT NULL,
      revision INTEGER NOT NULL,
      generation INTEGER NOT NULL,
      site TEXT NOT NULL,
      group_id TEXT,
      edit_version TEXT NOT NULL,
      report_sequence INTEGER NOT NULL,
      outcome TEXT NOT NULL,
      observations_json TEXT NOT NULL,
      policies_json TEXT NOT NULL,
      recorded_at INTEGER NOT NULL
    );
  `);
  const device = makeDevice('d1');
  const record = makeTargetRecord(device, { sequence: 5 });
  const policies = [{
    id: 'policy-1',
    module: 'terminal',
    action: 'deny',
    mode: 'enforce',
    version: 1,
  }];
  const deliveryId = '11111111-1111-4111-8111-111111111111';
  const contentJson = JSON.stringify(policies);
  db.prepare(`
    INSERT INTO console_device_policy_delivery
      (organization_id, device_id, binding, delivery_id, revision, generation,
       site, group_id, edit_version, content_json, issued_at, expires_at)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    'org-1',
    record.id,
    record.binding,
    deliveryId,
    1,
    record.generation,
    record.site,
    record.groupId,
    record.editVersion,
    contentJson,
    1000,
    61000,
  );
  const appliedObservations = JSON.stringify([{
    id: 'policy-1',
    version: 1,
    local: 'allow',
    effective: 'allow',
  }]);
  function addReceipt({ outcome, reportSequence, recordedAt }) {
    db.prepare(`
      INSERT INTO console_device_policy_receipt
        (organization_id, device_id, binding, delivery_id, revision, generation,
         site, group_id, edit_version, report_sequence, outcome,
         observations_json, policies_json, recorded_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1',
      record.id,
      record.binding,
      deliveryId,
      1,
      record.generation,
      record.site,
      record.groupId,
      record.editVersion,
      reportSequence,
      outcome,
      outcome === 'applied' ? appliedObservations : '[]',
      contentJson,
      recordedAt,
    );
  }
  return { db, record, policies, addReceipt };
}

function createHarness(options = {}) {
  const db = new DatabaseSync(':memory:');
  const devices = (options.devices ?? []).map(cloneDevice);
  const evidence = options.evidence ?? {};
  let scopeRevision = options.scopeRevision ?? scope('default');
  let sessionScopeRevision = scopeRevision;
  const calls = { list: 0, detail: 0 };
  const audits = [];
  const state = {
    admin: options.admin ?? true,
    now: options.now ?? 1_000_000,
    actorKey: options.actorKey ?? 'member-1',
  };

  const registry = {
    list(_member, params) {
      calls.list += 1;
      const requestedLimit = Number(params.get('limit'));
      const limit = Number.isSafeInteger(requestedLimit) && requestedLimit > 0
        ? Math.min(requestedLimit, 100)
        : 100;
      const cursor = params.get('cursor');
      const start = cursor === null ? 0 : Number(cursor);
      const items = devices
        .slice(start, start + limit)
        .map(cloneDevice);
      const next = start + items.length;
      return {
        items,
        nextCursor: next < devices.length ? String(next) : null,
        scopeRevision,
      };
    },
    detail(_member, id, withEvidence) {
      calls.detail += 1;
      assert.equal(withEvidence, true);
      const device = devices.find((entry) => entry.id === id);
      if (!device) return null;
      const raw = evidence[id] ?? {};
      return {
        scopeRevision,
        device: {
          ...cloneDevice(device),
          policyEvidence: {
            terminal: raw.terminal ?? null,
            'clipboard.text-image': raw['clipboard.text-image'] ?? null,
          },
        },
      };
    },
  };

  const ctx = {
    db,
    member: { id: 'member-1' },
    session: { organization: { id: options.organizationId ?? 'org-1' }, scopeRevision: sessionScopeRevision },
    sessionRevision: options.sessionRevision ?? sessionRev('default'),
    registry,
    config: {},
    now: state.now,
    admin: state.admin,
    actorKey: state.actorKey,
    audit(event, target, summary) {
      audits.push({ event, target, summary });
    },
    requireAdmin() {
      if (!state.admin) throw new RequestError(403, 'admin-required');
    },
  };

  return {
    ctx,
    db,
    devices,
    evidence,
    audits,
    calls,
    registry,
    currentScope() {
      return scopeRevision;
    },
    setNow(value) {
      state.now = value;
      ctx.now = value;
    },
    setAdmin(value) {
      state.admin = value;
      ctx.admin = value;
    },
    setActorKey(value) {
      state.actorKey = value;
      ctx.actorKey = value;
    },
    setScopeRevision(value) {
      scopeRevision = value;
      sessionScopeRevision = value;
      ctx.session.scopeRevision = value;
    },
    setRegistryScopeRevision(value) {
      scopeRevision = value;
    },
    setSessionScopeRevision(value) {
      sessionScopeRevision = value;
      ctx.session.scopeRevision = value;
    },
    setSessionRevision(value) {
      ctx.sessionRevision = value;
    },
  };
}

function assertRequestError(fn, expectedStatus, expectedCode) {
  let thrown = null;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown, 'expected function to throw');
  assert.ok(thrown instanceof RequestError, 'expected RequestError');
  const actualCode = thrown.code ?? thrown.errorCode;
  if (actualCode !== undefined && expectedCode !== undefined) {
    assert.equal(actualCode, expectedCode);
  }
  const actualStatus = thrown.status ?? thrown.statusCode;
  if (actualStatus !== undefined && expectedStatus !== undefined) {
    assert.equal(actualStatus, expectedStatus);
  }
}

function publishNew(h, overrides = {}) {
  const request = newPolicy(overrides);
  const preview = pre(h.ctx, request);
  const published = pub(h.ctx, { ...request, digest: preview.digest });
  return { request, preview, published, item: published.items.find((entry) => entry.title === request.title) };
}

test('policy.list returns an empty scope and desiredPolicies starts empty', () => {
  const h = createHarness({ devices: [] });
  assert.deepEqual(policy(h.ctx, 'policy.list', {}), { items: [], groups: [] });
  assert.deepEqual(
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: null }),
    [],
  );
});

test('admin rights and exact payloads are required', () => {
  const h = createHarness({ devices: [] });
  h.setAdmin(false);
  assertRequestError(() => policy(h.ctx, 'policy.list', {}), 403, 'admin-required');
  assertRequestError(
    () => act(h.ctx, 'policy.preview-rollback', { id: 'p', version: 1, targetVersion: 1 }),
    403,
    'admin-required',
  );
  assertRequestError(
    () => act(h.ctx, 'policy.rollback', { id: 'p', version: 1, targetVersion: 1, digest: 'x' }),
    403,
    'admin-required',
  );
  h.setAdmin(true);

  assertRequestError(
    () => policy(h.ctx, 'policy.list', { extra: true }),
    400,
    'invalid-payload',
  );
  assertRequestError(
    () => policy(h.ctx, 'policy.preview', newPolicy({ extra: true })),
    400,
    'invalid-payload',
  );
  assertRequestError(
    () => policy(h.ctx, 'policy.preview', newPolicy({ module: 'session.view-only' })),
    400,
    'unsupported-module',
  );
  assertRequestError(
    () => policy(h.ctx, 'policy.preview', newPolicy({ title: '   ' })),
    400,
    'invalid-payload',
  );
  assertRequestError(
    () => policy(h.ctx, 'policy.missing', {}),
    400,
    'unknown-action',
  );
  assertRequestError(
    () => act(h.ctx, 'policy.preview-rollback', { id: 'p', version: 1, targetVersion: 1, extra: true }),
    400,
    'invalid-payload',
  );
  assertRequestError(
    () => act(h.ctx, 'policy.rollback', { id: 'p', version: 1, targetVersion: 1 }),
    400,
    'invalid-payload',
  );
});

test('device editVersion is a raw 64 lowercase hex string and scope revisions are exact 64 hex strings', () => {
  const numeric = createHarness({
    devices: [makeDevice('d1', { editVersion: 1 })],
  });
  assertRequestError(() => pre(numeric.ctx, newPolicy()), 502, 'registry-invalid');

  const uppercase = createHarness({
    devices: [makeDevice('d1', { editVersion: 'A'.repeat(64) })],
  });
  assertRequestError(() => pre(uppercase.ctx, newPolicy()), 502, 'registry-invalid');

  const h = createHarness({ devices: [makeDevice('d1')] });
  assert.equal(pre(h.ctx, newPolicy()).targets, 1);

  h.setRegistryScopeRevision(scope('changed'));
  assertRequestError(() => policy(h.ctx, 'policy.list', {}), 409, 'stale-scope');

  const numericScope = createHarness({ devices: [makeDevice('d1')] });
  numericScope.setSessionScopeRevision(9);
  assertRequestError(() => policy(numericScope.ctx, 'policy.list', {}), 409, 'stale-scope');
});

test('detail scope is wrapped and 401/403/stale detail scope are never swallowed', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const originalDetail = h.registry.detail;
  h.registry.detail = (...args) => ({ ...originalDetail(...args), scopeRevision: scope('other') });
  assertRequestError(() => pre(h.ctx, newPolicy()), 409, 'stale-scope');

  h.registry.detail = () => {
    throw new RequestError(401, 'unauthorized');
  };
  assertRequestError(() => pre(h.ctx, newPolicy()), 401, 'unauthorized');

  h.registry.detail = () => {
    throw new RequestError(403, 'forbidden');
  };
  assertRequestError(() => pre(h.ctx, newPolicy()), 403, 'forbidden');

  h.registry.detail = (member, id, withEvidence) => {
    const detail = originalDetail(member, id, withEvidence);
    return {
      ...detail,
      device: { ...detail.device, editVersion: editVersion(id, 99) },
    };
  };
  assertRequestError(() => pre(h.ctx, newPolicy()), 409, 'stale-scope');
});

test('preview and publish create an active policy, counts and desired delivery', () => {
  const h = createHarness({
    devices: [makeDevice('d1', { editVersion: editVersion('d1', 3) })],
    evidence: {},
  });

  const request = newPolicy({ groupId: 'group-a' });
  const preview = pre(h.ctx, request);
  assert.equal(preview.targets, 1);
  assert.deepEqual(preview.conflicts, []);
  assert.equal(preview.different, 0);
  assert.equal(preview.unknown, 1);
  assert.equal(preview.digest.length, 64);

  const published = pub(h.ctx, { ...request, digest: preview.digest });
  assert.equal(published.items.length, 1);
  const item = published.items[0];
  assert.equal(item.title, 'Terminal policy');
  assert.equal(item.module, 'terminal');
  assert.equal(item.action, 'deny');
  assert.equal(item.groupId, 'group-a');
  assert.equal(item.mode, 'enforce');
  assert.equal(item.enabled, true);
  assert.equal(item.version, 1);
  assert.equal(item.targets, 1);
  assert.equal(item.compliant, 0);
  assert.equal(item.unknown, 1);
  assert.deepEqual(item.versions, [1]);
  assert.equal(typeof item.source, 'string');
  assert.ok(item.source.length > 0);
  assert.deepEqual(published.groups, [
    { id: 'group-a', label: 'Group A', siteId: 'site-1' },
  ]);

  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].event, 'policy.publish');

  assert.deepEqual(
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-a' }),
    [{ id: item.id, module: 'terminal', action: 'deny', mode: 'enforce', version: 1 }],
  );
  assert.deepEqual(
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-b' }),
    [],
  );
  assert.deepEqual(
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: null }),
    [],
  );

  assertRequestError(
    () => pub(h.ctx, { ...request, digest: preview.digest }),
    409,
    'preview-used',
  );
});

test('compliance uses exact issued version/module/action only from post-publication receipts on the current binding', () => {
  const now = 1_000_000;
  const h = createHarness({
    devices: [makeDevice('d1')],
    evidence: {
      d1: { terminal: makeEvidence(1, 'deny', now - 1000) },
    },
    now,
  });

  const request = newPolicy({ module: 'terminal', action: 'deny', groupId: 'group-a' });
  const preview = pre(h.ctx, request);
  assert.equal(preview.targets, 1);
  assert.equal(preview.different, 0);
  assert.equal(preview.unknown, 0);

  const published = pub(h.ctx, { ...request, digest: preview.digest });
  const item = published.items[0];
  assert.equal(item.version, 2);
  assert.equal(item.compliant, 0);
  assert.equal(item.unknown, 0);

  h.evidence.d1.terminal = makeEvidence(2, 'deny', now + 1000);
  assert.equal(policy(h.ctx, 'policy.list', {}).items[0].compliant, 1);

  h.evidence.d1.terminal = makeEvidence(2, 'allow', now + 1000);
  assert.equal(policy(h.ctx, 'policy.list', {}).items[0].compliant, 0);

  h.evidence.d1.terminal = makeEvidence(2, 'deny', now + 1000, { local: 'deny' });
  assert.equal(policy(h.ctx, 'policy.list', {}).items[0].compliant, 1);

  h.evidence.d1.terminal = makeEvidence(2, 'allow', now + 1000, { local: 'deny' });
  assert.equal(policy(h.ctx, 'policy.list', {}).items[0].compliant, 0);

  h.evidence.d1.terminal = makeEvidence(2, 'deny', now + 1000);
  const originalDetail = h.registry.detail;
  h.registry.detail = (...args) => {
    const detail = originalDetail(...args);
    return {
      scopeRevision: detail.scopeRevision,
      policyEvidence: detail.device.policyEvidence,
      device: {
        id: detail.device.id,
        editVersion: detail.device.editVersion,
        reportState: detail.device.reportState,
        reportSuspended: detail.device.reportSuspended,
      },
    };
  };
  const topLevelOnly = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(topLevelOnly.compliant, 0);
  assert.equal(topLevelOnly.unknown, 1);
});

test('pre-publication matching reports, suspended and unknown devices are never compliant', () => {
  const now = 1_000_000;
  const h = createHarness({ devices: [makeDevice('d1')], evidence: { d1: {} }, now });

  const { item } = publishNew(h, { title: 'Deny terminal', action: 'deny' });
  assert.equal(item.version, 1);
  assert.equal(item.compliant, 0);

  h.evidence.d1.terminal = makeEvidence(1, 'deny', now - 1000);
  let listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(listed.compliant, 0);
  assert.equal(listed.unknown, 1);

  h.evidence.d1.terminal = makeEvidence(1, 'deny', now + 1000);
  listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(listed.compliant, 1);
  assert.equal(listed.unknown, 0);

  h.devices[0].reportSuspended = true;
  listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(listed.compliant, 0);
  assert.equal(listed.unknown, 1);

  h.devices[0].reportSuspended = false;
  h.devices[0].reportState = 'offline';
  listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(listed.compliant, 0);
  assert.equal(listed.unknown, 1);

  h.devices[0].reportState = 'normal';
  h.evidence.d1.terminal = null;
  listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(listed.compliant, 0);
  assert.equal(listed.unknown, 1);
});

test('preview digests use a unique nonce and used previews are not resurrected by re-preview', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const request = newPolicy({ groupId: 'group-a' });

  const first = pre(h.ctx, request);
  const second = pre(h.ctx, request);
  assert.notEqual(first.digest, second.digest);

  const published = pub(h.ctx, { ...request, digest: first.digest });
  const policyId = published.items[0].id;
  assert.equal(published.items[0].version, 1);

  const stored = h.db
    .prepare('SELECT used_at AS usedAt FROM console_policy_previews WHERE digest = ?')
    .get(first.digest);
  assert.equal(Number(stored.usedAt), h.ctx.now);

  const otherRequest = newPolicy({
    title: 'Clipboard policy',
    module: 'clipboard.text-image',
    action: 'allow',
    groupId: 'group-a',
  });
  const third = pre(h.ctx, otherRequest);
  assert.notEqual(third.digest, first.digest);
  assert.notEqual(third.digest, second.digest);
  const storedAgain = h.db
    .prepare('SELECT used_at AS usedAt FROM console_policy_previews WHERE digest = ?')
    .get(first.digest);
  assert.equal(Number(storedAgain.usedAt), h.ctx.now);

  assertRequestError(
    () => pub(h.ctx, { ...request, digest: first.digest }),
    409,
    'preview-used',
  );
  assertRequestError(
    () => pub(h.ctx, { ...request, digest: second.digest }),
    409,
    'stale-preview',
  );
  assert.ok(policyId);
});

test('publish fails closed for stale actor, ruleset, scope revision, targets, editVersion and expiry', () => {
  const now = 1_000_000;

  const edit = createHarness({ devices: [makeDevice('d1')], now });
  const editReq = newPolicy();
  const editPreview = pre(edit.ctx, editReq);
  edit.devices[0].editVersion = editVersion('d1', 2);
  assertRequestError(() => pub(edit.ctx, { ...editReq, digest: editPreview.digest }), 409, 'stale-preview');

  const actor = createHarness({ devices: [makeDevice('d1')], now });
  const actorReq = newPolicy();
  const actorPreview = pre(actor.ctx, actorReq);
  actor.setActorKey('member-2');
  assertRequestError(() => pub(actor.ctx, { ...actorReq, digest: actorPreview.digest }), 409, 'stale-preview');

  const ruleset = createHarness({ devices: [makeDevice('d1')], now });
  const terminalReq = newPolicy({ title: 'Terminal' });
  const clipboardReq = newPolicy({ title: 'Clipboard', module: 'clipboard.text-image', action: 'allow' });
  const terminalPreview = pre(ruleset.ctx, terminalReq);
  const clipboardPreview = pre(ruleset.ctx, clipboardReq);
  pub(ruleset.ctx, { ...clipboardReq, digest: clipboardPreview.digest });
  assertRequestError(
    () => pub(ruleset.ctx, { ...terminalReq, digest: terminalPreview.digest }),
    409,
    'stale-preview',
  );

  const scopeChange = createHarness({ devices: [makeDevice('d1')], now });
  const scopeReq = newPolicy();
  const scopePreview = pre(scopeChange.ctx, scopeReq);
  scopeChange.setScopeRevision(scope('next'));
  assertRequestError(
    () => pub(scopeChange.ctx, { ...scopeReq, digest: scopePreview.digest }),
    409,
    'stale-preview',
  );

  const target = createHarness({ devices: [makeDevice('d1')], now });
  const targetReq = newPolicy();
  const targetPreview = pre(target.ctx, targetReq);
  target.devices.push(makeDevice('d2'));
  assertRequestError(
    () => pub(target.ctx, { ...targetReq, digest: targetPreview.digest }),
    409,
    'stale-preview',
  );

  const expired = createHarness({ devices: [makeDevice('d1')], now });
  const expiredReq = newPolicy();
  const expiredPreview = pre(expired.ctx, expiredReq);
  expired.setNow(now + PREVIEW_TTL_MS);
  assertRequestError(
    () => pub(expired.ctx, { ...expiredReq, digest: expiredPreview.digest }),
    409,
    'preview-expired',
  );
  assertRequestError(
    () => pub(expired.ctx, { ...expiredReq, digest: 'not-a-real-digest' }),
    409,
    'stale-preview',
  );
});

test('versions are monotonic across module and organization as well as observed versions', () => {
  const now = 1_000_000;
  const h = createHarness({
    devices: [
      makeDevice('d1', { group: { id: 'group-a', label: 'Group A' } }),
      makeDevice('d2', { group: { id: 'group-b', label: 'Group B' } }),
    ],
    evidence: { d1: { terminal: makeEvidence(5, 'deny', now - 1000) } },
    now,
  });

  const first = publishNew(h, { title: 'Group A terminal', groupId: 'group-a' });
  assert.equal(first.item.version, 6);

  const second = publishNew(h, { title: 'Group B terminal', groupId: 'group-b' });
  assert.equal(second.item.version, 7);

  const listed = policy(h.ctx, 'policy.list', {}).items;
  assert.deepEqual(listed.map((entry) => entry.version).sort((a, b) => a - b), [6, 7]);
});

test('conflicts detect same target+module even with the same action and block publish', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });

  const firstRequest = newPolicy({ groupId: 'group-a', action: 'deny' });
  const firstPreview = pre(h.ctx, firstRequest);
  const first = pub(h.ctx, { ...firstRequest, digest: firstPreview.digest }).items[0];

  const secondRequest = newPolicy({
    title: 'Second deny',
    groupId: 'group-a',
    action: 'deny',
    mode: 'enforce',
  });
  const secondPreview = pre(h.ctx, secondRequest);
  assert.deepEqual(secondPreview.conflicts, [first.id]);
  assertRequestError(
    () => pub(h.ctx, { ...secondRequest, digest: secondPreview.digest }),
    409,
    'policy-conflict',
  );

  const globalRequest = newPolicy({ title: 'Global deny', groupId: null, action: 'deny' });
  assert.deepEqual(pre(h.ctx, globalRequest).conflicts, [first.id]);

  const otherModule = newPolicy({
    title: 'Clipboard allow',
    module: 'clipboard.text-image',
    action: 'allow',
    groupId: 'group-a',
  });
  assert.deepEqual(pre(h.ctx, otherModule).conflicts, []);

  const selfUpdate = {
    ...newPolicy({ groupId: 'group-a', action: 'deny' }),
    id: first.id,
    version: 1,
    title: 'Updated terminal rule',
  };
  assert.deepEqual(pre(h.ctx, selfUpdate).conflicts, []);
});

test('rollback requires a rollback preview digest and creates a new monotonic version', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });

  const firstRequest = newPolicy({ title: 'Version one', action: 'deny' });
  const first = pub(h.ctx, { ...firstRequest, digest: pre(h.ctx, firstRequest).digest }).items[0];
  assert.equal(first.version, 1);

  const secondRequest = {
    ...newPolicy({ title: 'Version two', action: 'allow' }),
    id: first.id,
    version: 1,
  };
  const secondPreview = pre(h.ctx, secondRequest);
  const second = pub(h.ctx, { ...secondRequest, digest: secondPreview.digest }).items[0];
  assert.equal(second.version, 2);
  assert.equal(second.title, 'Version two');
  assert.deepEqual(second.versions, [1, 2]);

  assertRequestError(
    () => pre(h.ctx, { ...newPolicy({ title: 'Stale' }), id: first.id, version: 1 }),
    409,
    'stale-version',
  );

  assertRequestError(
    () => rollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 }),
    400,
    'invalid-payload',
  );

  const rollbackPreview = preRollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 });
  assert.equal(rollbackPreview.targets, 1);
  assert.deepEqual(rollbackPreview.conflicts, []);
  assert.equal(rollbackPreview.different, 0);
  assert.equal(rollbackPreview.unknown, 1);
  assert.equal(rollbackPreview.digest.length, 64);

  const publishPreview = pre(h.ctx, {
    id: first.id,
    title: 'Version two',
    module: 'terminal',
    action: 'allow',
    groupId: 'group-a',
    mode: 'enforce',
    enabled: true,
    version: 2,
  });
  assertRequestError(
    () => rollback(h.ctx, {
      id: first.id,
      version: 2,
      targetVersion: 1,
      digest: publishPreview.digest,
    }),
    409,
    'stale-preview',
  );

  const rolled = rollback(h.ctx, {
    id: first.id,
    version: 2,
    targetVersion: 1,
    digest: rollbackPreview.digest,
  });
  const third = rolled.items[0];
  assert.equal(third.version, 3);
  assert.equal(third.title, 'Version one');
  assert.equal(third.action, 'deny');
  assert.equal(third.enabled, true);
  assert.deepEqual(third.versions, [1, 2, 3]);
  assert.equal(third.targets, 1);
  assert.equal(third.compliant, 0);
  assert.equal(third.unknown, 1);
  assert.equal(h.audits.at(-1).event, 'policy.rollback');
  assert.equal(h.audits.at(-1).target, first.id);

  assert.deepEqual(
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-a' }),
    [{ id: first.id, module: 'terminal', action: 'deny', mode: 'enforce', version: 3 }],
  );

  assertRequestError(
    () => rollback(h.ctx, {
      id: first.id,
      version: 2,
      targetVersion: 1,
      digest: rollbackPreview.digest,
    }),
    409,
    'preview-used',
  );

  const nextRollbackPreview = preRollback(h.ctx, { id: first.id, version: 3, targetVersion: 1 });
  const fourthRequest = {
    ...newPolicy({ title: 'Version four', action: 'allow' }),
    id: first.id,
    version: 3,
  };
  const fourthPreview = pre(h.ctx, fourthRequest);
  pub(h.ctx, { ...fourthRequest, digest: fourthPreview.digest });
  assertRequestError(
    () => rollback(h.ctx, {
      id: first.id,
      version: 3,
      targetVersion: 1,
      digest: nextRollbackPreview.digest,
    }),
    409,
    'stale-version',
  );

  assertRequestError(
    () => preRollback(h.ctx, { id: first.id, version: 4, targetVersion: 4 }),
    400,
    'invalid-rollback',
  );
  assertRequestError(
    () => preRollback(h.ctx, { id: first.id, version: 4, targetVersion: 99 }),
    404,
    'version-not-found',
  );
});

test('rollback preview reports conflicts before deployment and blocks rollback', () => {
  const h = createHarness({
    devices: [
      makeDevice('d1', { group: { id: 'group-a', label: 'Group A' } }),
      makeDevice('d2', { group: { id: 'group-b', label: 'Group B' } }),
    ],
  });

  const aRequest = newPolicy({ title: 'A v1', groupId: 'group-a', action: 'deny' });
  const a = pub(h.ctx, { ...aRequest, digest: pre(h.ctx, aRequest).digest }).items[0];

  const updateRequest = {
    ...newPolicy({ title: 'A v2', groupId: 'group-b', action: 'deny' }),
    id: a.id,
    version: 1,
  };
  pub(h.ctx, { ...updateRequest, digest: pre(h.ctx, updateRequest).digest });

  const bRequest = newPolicy({ title: 'B group A', groupId: 'group-a', action: 'deny' });
  const bPublished = pub(h.ctx, { ...bRequest, digest: pre(h.ctx, bRequest).digest });
  const b = bPublished.items.find((entry) => entry.title === 'B group A');

  const preview = preRollback(h.ctx, { id: a.id, version: 2, targetVersion: 1 });
  assert.deepEqual(preview.conflicts, [b.id]);
  assertRequestError(
    () => rollback(h.ctx, {
      id: a.id,
      version: 2,
      targetVersion: 1,
      digest: preview.digest,
    }),
    409,
    'policy-conflict',
  );
});

test('rollback preview and rollback enforce scope revisions and admin rights', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const firstRequest = newPolicy({ title: 'Version one', action: 'deny' });
  const first = pub(h.ctx, { ...firstRequest, digest: pre(h.ctx, firstRequest).digest }).items[0];
  const updateRequest = {
    ...newPolicy({ title: 'Version two', action: 'allow' }),
    id: first.id,
    version: 1,
  };
  pub(h.ctx, { ...updateRequest, digest: pre(h.ctx, updateRequest).digest });

  h.setAdmin(false);
  assertRequestError(
    () => preRollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 }),
    403,
    'admin-required',
  );
  h.setAdmin(true);

  const preview = preRollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 });
  h.setScopeRevision(scope('changed'));
  assertRequestError(
    () => rollback(h.ctx, {
      id: first.id,
      version: 2,
      targetVersion: 1,
      digest: preview.digest,
    }),
    409,
    'stale-preview',
  );
});

test('pagination is bounded and scope revision is enforced', () => {
  const devices = Array.from({ length: 105 }, (_, index) =>
    makeDevice(`device-${String(index).padStart(3, '0')}`));
  const h = createHarness({ devices, scopeRevision: scope('paged') });

  const request = newPolicy({ groupId: 'group-a' });
  const preview = pre(h.ctx, request);
  assert.equal(preview.targets, 105);
  assert.equal(preview.unknown, 105);
  assert.ok(h.calls.list >= 2);
  assert.equal(h.calls.detail, 105);
});

test('desiredPolicies filters by group and omits disabled policies', () => {
  const h = createHarness({
    devices: [
      makeDevice('d1', { group: { id: 'group-a', label: 'Group A' } }),
      makeDevice('d2', { group: { id: 'group-b', label: 'Group B' } }),
    ],
  });

  const terminalRequest = newPolicy({
    title: 'Global terminal',
    groupId: null,
    module: 'terminal',
    action: 'deny',
  });
  pub(h.ctx, { ...terminalRequest, digest: pre(h.ctx, terminalRequest).digest });

  const clipboardRequest = newPolicy({
    title: 'Group B clipboard',
    groupId: 'group-b',
    module: 'clipboard.text-image',
    action: 'allow',
  });
  const clipboardList = pub(h.ctx, {
    ...clipboardRequest,
    digest: pre(h.ctx, clipboardRequest).digest,
  });
  const clipboard = clipboardList.items.find((item) => item.title === 'Group B clipboard');

  const desiredA = desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-a' });
  assert.deepEqual(desiredA.map((entry) => entry.module), ['terminal']);

  const desiredB = desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-b' });
  assert.deepEqual(
    desiredB.map((entry) => entry.module),
    ['clipboard.text-image', 'terminal'],
  );

  const disableRequest = {
    ...newPolicy({
      title: 'Group B clipboard',
      groupId: 'group-b',
      module: 'clipboard.text-image',
      action: 'allow',
    }),
    id: clipboard.id,
    version: 1,
    enabled: false,
  };
  const disabledList = pub(h.ctx, {
    ...disableRequest,
    digest: pre(h.ctx, disableRequest).digest,
  });
  const disabled = disabledList.items.find((item) => item.id === clipboard.id);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.version, 2);

  const desiredBAfter = desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-b' });
  assert.deepEqual(desiredBAfter.map((entry) => entry.module), ['terminal']);
});

test('session revision is 32 lowercase hex and rotates preview digests', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const request = newPolicy();

  const preview = pre(h.ctx, request);
  h.setSessionRevision(sessionRev('second-login'));
  assertRequestError(
    () => pub(h.ctx, { ...request, digest: preview.digest }),
    409,
    'stale-preview',
  );

  const fresh = pre(h.ctx, request);
  pub(h.ctx, { ...request, digest: fresh.digest });

  const invalid = createHarness({ devices: [makeDevice('d1')] });
  for (const value of ['A'.repeat(32), '0'.repeat(31), '0'.repeat(33), 42, null, undefined]) {
    invalid.setSessionRevision(value);
    assertRequestError(() => policy(invalid.ctx, 'policy.list', {}), 409, 'stale-session');
  }
  invalid.setSessionRevision(sessionRev('valid'));
  assert.equal(policy(invalid.ctx, 'policy.list', {}).items.length, 0);
});

test('disabled policies report enabled false with zero compliance and unknown equal to targets', () => {
  const now = 1_000_000;
  const h = createHarness({ devices: [makeDevice('d1')], evidence: { d1: {} }, now });
  const request = newPolicy({ title: 'Disable me', action: 'deny' });
  const created = pub(h.ctx, { ...request, digest: pre(h.ctx, request).digest }).items[0];
  assert.equal(created.enabled, true);

  h.evidence.d1.terminal = makeEvidence(created.version, 'deny', now + 1000);
  assert.equal(policy(h.ctx, 'policy.list', {}).items[0].compliant, 1);

  const disableRequest = {
    ...newPolicy({ title: 'Disable me', action: 'deny' }),
    id: created.id,
    version: created.version,
    enabled: false,
  };
  const disabled = pub(h.ctx, {
    ...disableRequest,
    digest: pre(h.ctx, disableRequest).digest,
  }).items[0];
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.version, 2);
  assert.equal(disabled.targets, 1);
  assert.equal(disabled.compliant, 0);
  assert.equal(disabled.unknown, 1);

  h.evidence.d1.terminal = makeEvidence(disabled.version, 'deny', now + 2000);
  const listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.equal(listed.enabled, false);
  assert.equal(listed.compliant, 0);
  assert.equal(listed.unknown, 1);
});

test('existing policy can be disabled without address change when its group has no devices', () => {
  const h = createHarness({
    devices: [
      makeDevice('d1', { group: { id: 'group-a', label: 'Group A' } }),
      makeDevice('d2', { group: { id: 'group-b', label: 'Group B' } }),
    ],
  });

  const request = newPolicy({ title: 'Group B rule', groupId: 'group-b', action: 'deny' });
  const created = pub(h.ctx, { ...request, digest: pre(h.ctx, request).digest }).items
    .find((item) => item.title === 'Group B rule');
  assert.equal(created.targets, 1);

  h.devices.splice(1, 1);

  const disableRequest = {
    ...newPolicy({ title: 'Group B rule', groupId: 'group-b', action: 'deny' }),
    id: created.id,
    version: created.version,
    enabled: false,
  };
  const preview = pre(h.ctx, disableRequest);
  assert.equal(preview.targets, 0);
  assert.deepEqual(preview.conflicts, []);
  assert.equal(preview.different, 0);
  assert.equal(preview.unknown, 0);

  assertRequestError(
    () => pre(h.ctx, { ...disableRequest, groupId: 'group-c' }),
    404,
    'group-not-found',
  );
  assertRequestError(
    () => pre(h.ctx, {
      ...disableRequest,
      module: 'clipboard.text-image',
      action: 'allow',
    }),
    404,
    'group-not-found',
  );
  assertRequestError(
    () => pre(h.ctx, { ...disableRequest, enabled: true }),
    404,
    'group-not-found',
  );
  assertRequestError(
    () => pre(h.ctx, { ...disableRequest, version: created.version + 5 }),
    409,
    'stale-version',
  );
  assertRequestError(
    () => pre(h.ctx, { ...disableRequest, id: 'missing-policy' }),
    404,
    'policy-not-found',
  );
  assertRequestError(
    () => pre(h.ctx, newPolicy({ title: 'Missing group', groupId: 'group-c' })),
    404,
    'group-not-found',
  );

  h.setScopeRevision(scope('moved'));
  assertRequestError(
    () => pub(h.ctx, { ...disableRequest, digest: preview.digest }),
    409,
    'stale-preview',
  );

  const freshPreview = pre(h.ctx, disableRequest);
  const disabled = pub(h.ctx, { ...disableRequest, digest: freshPreview.digest }).items
    .find((item) => item.id === created.id);
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.version, 2);
  assert.equal(disabled.targets, 0);
  assert.equal(disabled.compliant, 0);
  assert.equal(disabled.unknown, 0);
});

test('preview compares current effective value while published compliance requires exact version', () => {
  const now = 1_000_000;
  const h = createHarness({
    devices: [makeDevice('d1')],
    evidence: { d1: { terminal: makeEvidence(7, 'deny', now - 1000) } },
    now,
  });

  const matching = pre(h.ctx, newPolicy({ title: 'Deny', action: 'deny' }));
  assert.equal(matching.targets, 1);
  assert.equal(matching.different, 0);
  assert.equal(matching.unknown, 0);

  const differing = pre(h.ctx, newPolicy({ title: 'Allow', action: 'allow' }));
  assert.equal(differing.different, 1);
  assert.equal(differing.unknown, 0);

  h.evidence.d1.terminal = makeEvidence(7, 'deny', now - 1000, { local: 'deny' });
  const localDeny = pre(h.ctx, newPolicy({ title: 'Allow local', action: 'allow' }));
  assert.equal(localDeny.different, 1);
  assert.equal(localDeny.unknown, 0);

  h.evidence.d1.terminal = makeEvidence(7, 'deny', now - 1000);
  const request = newPolicy({ title: 'Publish deny', action: 'deny' });
  const published = pub(h.ctx, { ...request, digest: pre(h.ctx, request).digest })
    .items.find((item) => item.title === 'Publish deny');
  assert.equal(published.version, 8);
  assert.equal(published.compliant, 0);
  assert.equal(published.unknown, 0);

  h.evidence.d1.terminal = makeEvidence(8, 'deny', now + 1000);
  const compliant = policy(h.ctx, 'policy.list', {}).items
    .find((item) => item.id === published.id);
  assert.equal(compliant.compliant, 1);
  assert.equal(compliant.unknown, 0);
});

test('legacy registries without delivery targets report unverified without changing observed compliance', () => {
  const now = 1_000_000;
  const h = createHarness({
    devices: [makeDevice('d1'), makeDevice('d2')],
    evidence: { d1: { terminal: makeEvidence(1, 'deny', now - 1000) }, d2: {} },
    now,
  });

  const { item } = publishNew(h, { title: 'Legacy delivery', action: 'deny' });
  assert.equal(item.version, 2);
  assert.notEqual(item.version, 1);
  assert.equal(item.targets, 2);
  assert.deepEqual(item.delivery, deliveryCounts({ unverified: 2 }));
  assert.equal(item.compliant, 0);
  assert.equal(item.unknown, 1);

  h.setNow(now + 2000);
  h.evidence.d1.terminal = makeEvidence(item.version, 'deny', now + 1000);
  const listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.deepEqual(listed.delivery, deliveryCounts({ unverified: 2 }));
  assert.equal(listed.compliant, 1);
  assert.equal(listed.unknown, 1);
});

test('delivery reports distinct receipt states from exact desired policies without deriving compliance', () => {
  const now = 1_000_000;
  const devices = ['d1', 'd2', 'd3', 'd4', 'd5'].map((id) => makeDevice(id));
  const h = createHarness({ devices, evidence: {}, now });
  const statuses = new Map([
    [hex('binding:d1'), 'pending'],
    [hex('binding:d2'), 'received'],
    [hex('binding:d3'), 'applied'],
    [hex('binding:d4'), 'rejected'],
    [hex('binding:d5'), 'unverified'],
  ]);
  const targetCalls = installTargets(h, targetMap(devices));
  const reads = installReader(h, (args) => {
    assert.equal(args.db, h.db);
    assert.equal(args.organization, 'org-1');
    assert.equal(args.now, now);
    assert.deepEqual(
      args.policies,
      desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-a' }),
    );
    return statuses.get(args.record.binding);
  });

  const { item } = publishNew(h, { title: 'Delivery', action: 'deny' });
  assert.equal(item.targets, 5);
  assert.deepEqual(item.delivery, deliveryCounts({
    pending: 1,
    received: 1,
    applied: 1,
    rejected: 1,
    unverified: 1,
  }));
  assert.deepEqual(Object.keys(item.delivery).sort(), [
    'applied', 'pending', 'received', 'rejected', 'unverified',
  ]);
  const serialized = JSON.stringify(item.delivery);
  assert.equal(serialized.includes('binding'), false);
  for (const device of devices) {
    assert.equal(serialized.includes(device.id), false);
  }
  assert.equal(item.compliant, 0);
  assert.equal(item.unknown, 5);
  assert.equal(reads.length, 5);
  assert.equal(targetCalls.length, 1);

  const listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.deepEqual(listed.delivery, item.delivery);
  assert.equal(listed.compliant, 0);
  assert.equal(listed.unknown, 5);
  assert.equal(reads.length, 10);
  assert.equal(targetCalls.length, 2);
});

test('delivery reports pending for a current binding with no pull receipt', () => {
  const now = 1_000_000;
  const device = makeDevice('d1');
  const h = createHarness({ devices: [device], evidence: {}, now });
  installTargets(h, targetMap([device]));
  const reads = installReader(h, (args) => {
    assert.equal(args.record.binding, hex('binding:d1'));
    assert.deepEqual(args.policies.map((entry) => [entry.module, entry.version]), [['terminal', 1]]);
    return 'pending';
  });

  const { item } = publishNew(h, { title: 'No pull', action: 'deny' });
  assert.deepEqual(item.delivery, deliveryCounts({ pending: 1 }));
  assert.equal(item.compliant, 0);
  assert.equal(item.unknown, 1);
  assert.equal(reads.length, 1);
});

test('missing, mismatched or invalid delivery records fall back to unverified', () => {
  const now = 1_000_000;

  function deliveryFor(records, device = makeDevice('d1')) {
    const h = createHarness({ devices: [device], evidence: {}, now });
    installTargets(h, records);
    const reads = installReader(h, () => 'applied');
    const { item } = publishNew(h, { title: 'Mismatch' });
    return { item, reads };
  }

  const validDevice = makeDevice('d1');
  const valid = deliveryFor(targetMap([validDevice]));
  assert.deepEqual(valid.item.delivery, deliveryCounts({ applied: 1 }));
  assert.equal(valid.reads.length, 1);

  const siteObject = deliveryFor(new Map([['d1', makeTargetRecord(validDevice, {
    site: { id: 'site-1', label: 'Site 1' },
  })]]));
  assert.deepEqual(siteObject.item.delivery, deliveryCounts({ applied: 1 }));

  const invalidCases = [
    new Map(),
    new Map([['d1', null]]),
    new Map([['d1', makeTargetRecord(validDevice, { id: 'd2' })]]),
    new Map([['d1', makeTargetRecord(validDevice, { editVersion: editVersion('d1', 2) })]]),
    new Map([['d1', makeTargetRecord(validDevice, { editVersion: 'A'.repeat(64) })]]),
    new Map([['d1', makeTargetRecord(validDevice, { groupId: 'group-b' })]]),
    new Map([['d1', makeTargetRecord(validDevice, { site: 'site-2' })]]),
    new Map([['d1', makeTargetRecord(validDevice, { site: undefined })]]),
    new Map([['d1', makeTargetRecord(validDevice, { binding: '' })]]),
    new Map([['d1', makeTargetRecord(validDevice, { binding: '   ' })]]),
    new Map([['d1', makeTargetRecord(validDevice, { binding: 42 })]]),
    new Map([['d1', makeTargetRecord(validDevice, { binding: 'bad\nbinding' })]]),
  ];
  for (const records of invalidCases) {
    const { item, reads } = deliveryFor(records);
    assert.deepEqual(item.delivery, deliveryCounts({ unverified: 1 }));
    assert.equal(reads.length, 0);
    assert.equal(item.compliant, 0);
  }

  const missingMap = deliveryFor(['not-a-map']);
  assert.deepEqual(missingMap.item.delivery, deliveryCounts({ unverified: 1 }));
});

test('delivery target lookup uses the validated scope revision and propagates expected errors', () => {
  const now = 1_000_000;

  const device = makeDevice('d1');
  const scoped = createHarness({ devices: [device], evidence: {}, now });
  const targetCalls = installTargets(scoped, targetMap([device]));
  installReader(scoped, () => 'applied');
  const { item } = publishNew(scoped, { title: 'Scope' });
  assert.ok(item);
  assert.equal(targetCalls.length, 1);
  assert.deepEqual(targetCalls[0], {
    member: scoped.ctx.member,
    revision: scoped.currentScope(),
  });

  scoped.setRegistryScopeRevision(scope('changed'));
  assertRequestError(() => policy(scoped.ctx, 'policy.list', {}), 409, 'stale-scope');
  assert.equal(targetCalls.length, 1);

  const listHarness = createHarness({ devices: [device], evidence: {}, now });
  publishNew(listHarness, { title: 'List errors' });
  for (const [status, code] of [[401, 'unauthorized'], [403, 'forbidden'], [409, 'stale-scope']]) {
    listHarness.registry.consolePolicyTargets = () => {
      throw new RequestError(status, code);
    };
    assertRequestError(() => policy(listHarness.ctx, 'policy.list', {}), status, code);
  }

  const publishHarness = createHarness({ devices: [device], evidence: {}, now });
  publishHarness.registry.consolePolicyTargets = () => {
    throw new RequestError(403, 'forbidden');
  };
  const request = newPolicy();
  const preview = pre(publishHarness.ctx, request);
  assertRequestError(
    () => pub(publishHarness.ctx, { ...request, digest: preview.digest }),
    403,
    'forbidden',
  );

  const rollbackHarness = createHarness({ devices: [device], evidence: {}, now });
  const firstRequest = newPolicy({ title: 'Rollback v1' });
  const first = pub(rollbackHarness.ctx, {
    ...firstRequest,
    digest: pre(rollbackHarness.ctx, firstRequest).digest,
  }).items[0];
  const secondRequest = {
    ...newPolicy({ title: 'Rollback v2', action: 'allow' }),
    id: first.id,
    version: 1,
  };
  pub(rollbackHarness.ctx, {
    ...secondRequest,
    digest: pre(rollbackHarness.ctx, secondRequest).digest,
  });
  const rollbackPreview = preRollback(rollbackHarness.ctx, {
    id: first.id,
    version: 2,
    targetVersion: 1,
  });
  rollbackHarness.registry.consolePolicyTargets = () => {
    throw new RequestError(401, 'unauthorized');
  };
  assertRequestError(
    () => rollback(rollbackHarness.ctx, {
      id: first.id,
      version: 2,
      targetVersion: 1,
      digest: rollbackPreview.digest,
    }),
    401,
    'unauthorized',
  );
});

test('disabled policies report unverified delivery with totals matching targets', () => {
  const now = 1_000_000;
  const device = makeDevice('d1');
  const h = createHarness({ devices: [device], evidence: {}, now });
  installTargets(h, targetMap([device]));
  const reads = installReader(h, () => 'applied');

  const { item } = publishNew(h, { title: 'Disable delivery', action: 'deny' });
  assert.deepEqual(item.delivery, deliveryCounts({ applied: 1 }));
  assert.equal(reads.length, 1);

  const disableRequest = {
    ...newPolicy({ title: 'Disable delivery', action: 'deny' }),
    id: item.id,
    version: item.version,
    enabled: false,
  };
  const disabled = pub(h.ctx, {
    ...disableRequest,
    digest: pre(h.ctx, disableRequest).digest,
  }).items[0];
  assert.equal(disabled.enabled, false);
  assert.equal(disabled.targets, 1);
  assert.deepEqual(disabled.delivery, deliveryCounts({ unverified: 1 }));
  assert.equal(reads.length, 1);

  const listed = policy(h.ctx, 'policy.list', {}).items[0];
  assert.deepEqual(listed.delivery, deliveryCounts({ unverified: 1 }));
  assert.equal(reads.length, 1);
});

test('rollback delivery validates the restored current version and uses the module clock', () => {
  const now = 1_000_000;
  const device = makeDevice('d1');
  const h = createHarness({ devices: [device], evidence: {}, now });
  installTargets(h, targetMap([device]));
  const reads = installReader(h, (args) => {
    const terminal = args.policies.find((entry) => entry.module === 'terminal');
    return terminal && terminal.version === 3 ? 'pending' : 'applied';
  });

  const firstRequest = newPolicy({ title: 'Version one', action: 'deny' });
  const first = pub(h.ctx, {
    ...firstRequest,
    digest: pre(h.ctx, firstRequest).digest,
  }).items[0];
  assert.deepEqual(first.delivery, deliveryCounts({ applied: 1 }));

  const secondRequest = {
    ...newPolicy({ title: 'Version two', action: 'allow' }),
    id: first.id,
    version: 1,
  };
  pub(h.ctx, {
    ...secondRequest,
    digest: pre(h.ctx, secondRequest).digest,
  });

  const rollbackPreview = preRollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 });
  const rolled = rollback(h.ctx, {
    id: first.id,
    version: 2,
    targetVersion: 1,
    digest: rollbackPreview.digest,
  }).items[0];
  assert.equal(rolled.version, 3);
  assert.deepEqual(rolled.delivery, deliveryCounts({ pending: 1 }));
  const lastRead = reads.at(-1);
  assert.equal(lastRead.now, now);
  assert.deepEqual(
    lastRead.policies,
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-a' }),
  );
  assert.equal(lastRead.policies.find((entry) => entry.module === 'terminal').version, 3);
});

test('list computes each device once and memoizes desired policies by group', () => {
  const now = 1_000_000;
  const devices = [
    makeDevice('a1', { group: { id: 'group-a', label: 'Group A' } }),
    makeDevice('a2', { group: { id: 'group-a', label: 'Group A' } }),
    makeDevice('b1', { group: { id: 'group-b', label: 'Group B' } }),
  ];
  const h = createHarness({ devices, evidence: {}, now });
  installTargets(h, targetMap(devices));
  const reads = installReader(h, () => 'applied');

  const terminalRequest = newPolicy({ title: 'Global terminal', groupId: null, action: 'deny' });
  pub(h.ctx, {
    ...terminalRequest,
    digest: pre(h.ctx, terminalRequest).digest,
  });
  assert.equal(reads.length, 3);
  const groupAReads = reads.filter((entry) => entry.record.groupId === 'group-a');
  const groupBReads = reads.filter((entry) => entry.record.groupId === 'group-b');
  assert.equal(groupAReads.length, 2);
  assert.equal(groupAReads[0].policies, groupAReads[1].policies);
  assert.equal(groupBReads.length, 1);
  assert.notEqual(groupAReads[0].policies, groupBReads[0].policies);

  const clipboardRequest = newPolicy({
    title: 'Global clipboard',
    groupId: null,
    module: 'clipboard.text-image',
    action: 'allow',
  });
  pub(h.ctx, {
    ...clipboardRequest,
    digest: pre(h.ctx, clipboardRequest).digest,
  });
  assert.equal(reads.length, 6);

  const listed = policy(h.ctx, 'policy.list', {});
  assert.equal(listed.items.length, 2);
  assert.equal(reads.length, 9);
  for (const item of listed.items) {
    assert.deepEqual(item.delivery, deliveryCounts({ applied: 3 }));
    assert.equal(item.targets, 3);
  }
});

test('non-admin callers are rejected before delivery targets or receipts are read', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  let targetCalls = 0;
  let readCalls = 0;
  h.registry.consolePolicyTargets = () => {
    targetCalls += 1;
    return new Map();
  };
  h.ctx.readPolicyDeliveryState = () => {
    readCalls += 1;
    return 'applied';
  };
  h.setAdmin(false);
  assertRequestError(() => policy(h.ctx, 'policy.list', {}), 403, 'admin-required');
  assert.equal(targetCalls, 0);
  assert.equal(readCalls, 0);
});

test('ignored console_policies insert rolls back publish and records no success audit', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const request = newPolicy({ title: 'Ignored policy row' });
  const preview = pre(h.ctx, request);
  h.db.exec(`
    CREATE TRIGGER ignore_policy_insert
    BEFORE INSERT ON console_policies
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertRequestError(
    () => pub(h.ctx, { ...request, digest: preview.digest }),
    409,
    'stale-version',
  );
  assert.equal(tableCount(h.db, 'console_policies'), 0);
  assert.equal(tableCount(h.db, 'console_policy_versions'), 0);
  assert.equal(previewUsedAt(h.db, preview.digest), null);
  assert.equal(h.audits.length, 0);

  h.db.exec('DROP TRIGGER ignore_policy_insert');
  const published = pub(h.ctx, { ...request, digest: preview.digest });
  assert.equal(published.items.length, 1);
  assert.equal(h.audits.length, 1);
  assert.equal(h.audits[0].event, 'policy.publish');
});

test('ignored version insert rolls back publish without active version, audit or consumed preview', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const request = newPolicy({ title: 'Ignored version row' });
  const preview = pre(h.ctx, request);
  h.db.exec(`
    CREATE TRIGGER ignore_version_insert
    BEFORE INSERT ON console_policy_versions
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertRequestError(
    () => pub(h.ctx, { ...request, digest: preview.digest }),
    409,
    'stale-version',
  );
  assert.equal(tableCount(h.db, 'console_policies'), 0);
  assert.equal(tableCount(h.db, 'console_policy_versions'), 0);
  assert.equal(previewUsedAt(h.db, preview.digest), null);
  assert.equal(h.audits.length, 0);

  h.db.exec('DROP TRIGGER ignore_version_insert');
  const published = pub(h.ctx, { ...request, digest: preview.digest });
  const first = published.items[0];
  assert.equal(first.version, 1);
  assert.equal(h.audits.length, 1);

  const update = {
    ...newPolicy({ title: 'Ignored version update' }),
    id: first.id,
    version: 1,
  };
  const updatePreview = pre(h.ctx, update);
  h.db.exec(`
    CREATE TRIGGER ignore_version_update_insert
    BEFORE INSERT ON console_policy_versions
    WHEN NEW.version = 2
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertRequestError(
    () => pub(h.ctx, { ...update, digest: updatePreview.digest }),
    409,
    'stale-version',
  );
  const active = h.db.prepare(
    `SELECT active_version AS activeVersion
       FROM console_policies
      WHERE organization_id = ? AND id = ?`,
  ).get('org-1', first.id);
  assert.equal(Number(active.activeVersion), 1);
  const versions = h.db.prepare(
    `SELECT version
       FROM console_policy_versions
      WHERE organization_id = ? AND policy_id = ?
      ORDER BY version ASC`,
  ).all('org-1', first.id);
  assert.deepEqual(versions.map((row) => Number(row.version)), [1]);
  assert.equal(previewUsedAt(h.db, updatePreview.digest), null);
  assert.equal(h.audits.length, 1);

  h.db.exec('DROP TRIGGER ignore_version_update_insert');
  const updated = pub(h.ctx, { ...update, digest: updatePreview.digest });
  assert.equal(updated.items[0].version, 2);
  assert.equal(h.audits.length, 2);
});

test('ignored version insert rolls back rollback without active version, audit or consumed preview', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const v1Request = newPolicy({ title: 'Rollback v1', action: 'deny' });
  const v1 = pub(h.ctx, {
    ...v1Request,
    digest: pre(h.ctx, v1Request).digest,
  }).items[0];
  const v2Request = {
    ...newPolicy({ title: 'Rollback v2', action: 'allow' }),
    id: v1.id,
    version: 1,
  };
  pub(h.ctx, { ...v2Request, digest: pre(h.ctx, v2Request).digest });

  const preview = preRollback(h.ctx, { id: v1.id, version: 2, targetVersion: 1 });
  h.db.exec(`
    CREATE TRIGGER ignore_rollback_version_insert
    BEFORE INSERT ON console_policy_versions
    WHEN NEW.version = 3
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertRequestError(
    () => rollback(h.ctx, {
      id: v1.id,
      version: 2,
      targetVersion: 1,
      digest: preview.digest,
    }),
    409,
    'stale-version',
  );
  const active = h.db.prepare(
    `SELECT active_version AS activeVersion
       FROM console_policies
      WHERE organization_id = ? AND id = ?`,
  ).get('org-1', v1.id);
  assert.equal(Number(active.activeVersion), 2);
  const versions = h.db.prepare(
    `SELECT version
       FROM console_policy_versions
      WHERE organization_id = ? AND policy_id = ?
      ORDER BY version ASC`,
  ).all('org-1', v1.id);
  assert.deepEqual(versions.map((row) => Number(row.version)), [1, 2]);
  assert.equal(previewUsedAt(h.db, preview.digest), null);
  assert.equal(h.audits.length, 2);
  assert.deepEqual(
    desiredPolicies({ db: h.db, organizationId: 'org-1', groupId: 'group-a' }),
    [{ id: v1.id, module: 'terminal', action: 'allow', mode: 'enforce', version: 2 }],
  );

  h.db.exec('DROP TRIGGER ignore_rollback_version_insert');
  const rolled = rollback(h.ctx, {
    id: v1.id,
    version: 2,
    targetVersion: 1,
    digest: preview.digest,
  });
  assert.equal(rolled.items[0].version, 3);
  assert.equal(h.audits.length, 3);
  assert.equal(h.audits[2].event, 'policy.rollback');
});

test('safe-integer MAX version ceiling rejects create, update and rollback before consuming preview', () => {
  const create = createHarness({ devices: [makeDevice('d1')] });
  const createRequest = newPolicy({ title: 'Ceiling create' });
  const createPreview = pre(create.ctx, createRequest);
  insertCeilingPolicy(create);
  assertRequestError(
    () => pub(create.ctx, { ...createRequest, digest: createPreview.digest }),
    409,
    'stale-version',
  );
  assert.equal(previewUsedAt(create.db, createPreview.digest), null);
  assert.equal(tableCount(create.db, 'console_policies'), 1);
  assert.equal(tableCount(create.db, 'console_policy_versions'), 1);
  assert.equal(create.audits.length, 0);

  const existing = createHarness({ devices: [makeDevice('d1')] });
  const v1Request = newPolicy({ title: 'Ceiling existing v1' });
  const v1 = pub(existing.ctx, {
    ...v1Request,
    digest: pre(existing.ctx, v1Request).digest,
  }).items[0];
  const updateRequest = {
    ...newPolicy({ title: 'Ceiling existing v2' }),
    id: v1.id,
    version: 1,
  };
  const updatePreview = pre(existing.ctx, updateRequest);
  insertCeilingPolicy(existing);
  assertRequestError(
    () => pub(existing.ctx, { ...updateRequest, digest: updatePreview.digest }),
    409,
    'stale-version',
  );
  const activeAfterUpdate = existing.db.prepare(
    `SELECT active_version AS activeVersion
       FROM console_policies
      WHERE organization_id = ? AND id = ?`,
  ).get('org-1', v1.id);
  assert.equal(Number(activeAfterUpdate.activeVersion), 1);
  const updateVersions = existing.db.prepare(
    `SELECT version
       FROM console_policy_versions
      WHERE organization_id = ? AND policy_id = ?
      ORDER BY version ASC`,
  ).all('org-1', v1.id);
  assert.deepEqual(updateVersions.map((row) => Number(row.version)), [1]);
  assert.equal(previewUsedAt(existing.db, updatePreview.digest), null);
  assert.equal(existing.audits.length, 1);

  const rolledBack = createHarness({ devices: [makeDevice('d1')] });
  const rbV1Request = newPolicy({ title: 'Ceiling rollback v1' });
  const rbV1 = pub(rolledBack.ctx, {
    ...rbV1Request,
    digest: pre(rolledBack.ctx, rbV1Request).digest,
  }).items[0];
  const rbV2Request = {
    ...newPolicy({ title: 'Ceiling rollback v2', action: 'allow' }),
    id: rbV1.id,
    version: 1,
  };
  pub(rolledBack.ctx, {
    ...rbV2Request,
    digest: pre(rolledBack.ctx, rbV2Request).digest,
  });
  const rollbackPreview = preRollback(rolledBack.ctx, {
    id: rbV1.id,
    version: 2,
    targetVersion: 1,
  });
  insertCeilingPolicy(rolledBack);
  assertRequestError(
    () => rollback(rolledBack.ctx, {
      id: rbV1.id,
      version: 2,
      targetVersion: 1,
      digest: rollbackPreview.digest,
    }),
    409,
    'stale-version',
  );
  const activeAfterRollback = rolledBack.db.prepare(
    `SELECT active_version AS activeVersion
       FROM console_policies
      WHERE organization_id = ? AND id = ?`,
  ).get('org-1', rbV1.id);
  assert.equal(Number(activeAfterRollback.activeVersion), 2);
  const rollbackVersions = rolledBack.db.prepare(
    `SELECT version
       FROM console_policy_versions
      WHERE organization_id = ? AND policy_id = ?
      ORDER BY version ASC`,
  ).all('org-1', rbV1.id);
  assert.deepEqual(rollbackVersions.map((row) => Number(row.version)), [1, 2]);
  assert.equal(previewUsedAt(rolledBack.db, rollbackPreview.digest), null);
  assert.equal(rolledBack.audits.length, 2);
});

test('delivery state accepts equal recorded times and preserves replayed report sequences', () => {
  const equal = createDeliveryFixture();
  equal.addReceipt({ outcome: 'received', reportSequence: 1, recordedAt: 5000 });
  equal.addReceipt({ outcome: 'applied', reportSequence: 2, recordedAt: 5000 });
  assert.equal(
    readPolicyDeliveryState({
      db: equal.db,
      organization: 'org-1',
      record: equal.record,
      policies: equal.policies,
      now: 10_000,
    }),
    'applied',
  );

  const replay = createDeliveryFixture();
  replay.addReceipt({ outcome: 'received', reportSequence: 1, recordedAt: 5000 });
  replay.addReceipt({ outcome: 'applied', reportSequence: 1, recordedAt: 5000 });
  assert.equal(
    readPolicyDeliveryState({
      db: replay.db,
      organization: 'org-1',
      record: replay.record,
      policies: replay.policies,
      now: 10_000,
    }),
    'applied',
  );
});

test('delivery state marks a terminal receipt with an earlier time than received unverified', () => {
  const reversed = createDeliveryFixture();
  reversed.addReceipt({ outcome: 'received', reportSequence: 1, recordedAt: 6000 });
  reversed.addReceipt({ outcome: 'applied', reportSequence: 2, recordedAt: 5000 });
  assert.equal(
    readPolicyDeliveryState({
      db: reversed.db,
      organization: 'org-1',
      record: reversed.record,
      policies: reversed.policies,
      now: 10_000,
    }),
    'unverified',
  );

  const reversedSameSequence = createDeliveryFixture();
  reversedSameSequence.addReceipt({ outcome: 'received', reportSequence: 1, recordedAt: 6000 });
  reversedSameSequence.addReceipt({ outcome: 'applied', reportSequence: 1, recordedAt: 5000 });
  assert.equal(
    readPolicyDeliveryState({
      db: reversedSameSequence.db,
      organization: 'org-1',
      record: reversedSameSequence.record,
      policies: reversedSameSequence.policies,
      now: 10_000,
    }),
    'unverified',
  );

  const regressedSequence = createDeliveryFixture();
  regressedSequence.addReceipt({ outcome: 'received', reportSequence: 2, recordedAt: 4000 });
  regressedSequence.addReceipt({ outcome: 'applied', reportSequence: 1, recordedAt: 5000 });
  assert.equal(
    readPolicyDeliveryState({
      db: regressedSequence.db,
      organization: 'org-1',
      record: regressedSequence.record,
      policies: regressedSequence.policies,
      now: 10_000,
    }),
    'unverified',
  );

  const advancing = createDeliveryFixture();
  advancing.addReceipt({ outcome: 'received', reportSequence: 1, recordedAt: 4000 });
  advancing.addReceipt({ outcome: 'applied', reportSequence: 2, recordedAt: 5000 });
  assert.equal(
    readPolicyDeliveryState({
      db: advancing.db,
      organization: 'org-1',
      record: advancing.record,
      policies: advancing.policies,
      now: 10_000,
    }),
    'applied',
  );
});

test('ignored preview insert fails preview instead of returning a phantom digest', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  policy(h.ctx, 'policy.list', {});
  h.db.exec(`
    CREATE TRIGGER ignore_preview_insert
    BEFORE INSERT ON console_policy_previews
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertRequestError(() => pre(h.ctx, newPolicy()), 503, 'preview-unavailable');
  assert.equal(tableCount(h.db, 'console_policy_previews'), 0);
  assert.equal(h.audits.length, 0);

  h.db.exec('DROP TRIGGER ignore_preview_insert');
  const preview = pre(h.ctx, newPolicy());
  assert.equal(preview.digest.length, 64);
  assert.equal(tableCount(h.db, 'console_policy_previews'), 1);
});

test('ignored preview insert fails rollback preview instead of returning a phantom digest', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const firstRequest = newPolicy({ title: 'Rollback preview v1', action: 'deny' });
  const first = pub(h.ctx, {
    ...firstRequest,
    digest: pre(h.ctx, firstRequest).digest,
  }).items[0];
  const secondRequest = {
    ...newPolicy({ title: 'Rollback preview v2', action: 'allow' }),
    id: first.id,
    version: 1,
  };
  pub(h.ctx, {
    ...secondRequest,
    digest: pre(h.ctx, secondRequest).digest,
  });

  const before = tableCount(h.db, 'console_policy_previews');
  h.db.exec(`
    CREATE TRIGGER ignore_rollback_preview_insert
    BEFORE INSERT ON console_policy_previews
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertRequestError(
    () => preRollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 }),
    503,
    'preview-unavailable',
  );
  assert.equal(tableCount(h.db, 'console_policy_previews'), before);
  assert.equal(h.audits.length, 2);

  h.db.exec('DROP TRIGGER ignore_rollback_preview_insert');
  const preview = preRollback(h.ctx, { id: first.id, version: 2, targetVersion: 1 });
  assert.equal(preview.digest.length, 64);
  const rolled = rollback(h.ctx, {
    id: first.id,
    version: 2,
    targetVersion: 1,
    digest: preview.digest,
  });
  assert.equal(rolled.items[0].version, 3);
  assert.equal(h.audits.length, 3);
});

function captureAuditCalls(h) {
  const calls = [];
  h.ctx.audit = (...args) => {
    calls.push(args);
  };
  return calls;
}

test('policy.publish and policy.rollback audit with the group id and policy id target', () => {
  const h = createHarness({ devices: [makeDevice('d1')] });
  const calls = captureAuditCalls(h);

  const v1Request = newPolicy({ title: 'Scoped audit v1', groupId: 'group-a', action: 'deny' });
  const v1 = pub(h.ctx, { ...v1Request, digest: pre(h.ctx, v1Request).digest }).items[0];

  const v2Request = {
    ...newPolicy({ title: 'Scoped audit v2', groupId: 'group-a', action: 'allow' }),
    id: v1.id,
    version: 1,
  };
  pub(h.ctx, { ...v2Request, digest: pre(h.ctx, v2Request).digest });

  const rollbackPreview = preRollback(h.ctx, { id: v1.id, version: 2, targetVersion: 1 });
  rollback(h.ctx, {
    id: v1.id,
    version: 2,
    targetVersion: 1,
    digest: rollbackPreview.digest,
  });

  assert.deepEqual(
    calls.map(([event, target, , groupId]) => [event, target, groupId]),
    [
      ['policy.publish', v1.id, 'group-a'],
      ['policy.publish', v1.id, 'group-a'],
      ['policy.rollback', v1.id, 'group-a'],
    ],
  );
  for (const [, , summary] of calls) assert.equal(typeof summary, 'string');
});

test('policy audit uses the event-time group across group changes and leaves global policies unscoped', () => {
  const h = createHarness({
    devices: [
      makeDevice('d1', { group: { id: 'group-a', label: 'Group A' } }),
      makeDevice('d2', { group: { id: 'group-b', label: 'Group B' } }),
    ],
  });
  const calls = captureAuditCalls(h);

  const aRequest = newPolicy({ title: 'Group A v1', groupId: 'group-a', action: 'deny' });
  const a = pub(h.ctx, { ...aRequest, digest: pre(h.ctx, aRequest).digest }).items[0];

  const bRequest = {
    ...newPolicy({ title: 'Group B v2', groupId: 'group-b', action: 'deny' }),
    id: a.id,
    version: 1,
  };
  pub(h.ctx, { ...bRequest, digest: pre(h.ctx, bRequest).digest });

  const rollbackPreview = preRollback(h.ctx, { id: a.id, version: 2, targetVersion: 1 });
  rollback(h.ctx, {
    id: a.id,
    version: 2,
    targetVersion: 1,
    digest: rollbackPreview.digest,
  });

  assert.deepEqual(
    calls.map(([event, target, , groupId]) => [event, target, groupId]),
    [
      ['policy.publish', a.id, 'group-a'],
      ['policy.publish', a.id, 'group-b'],
      ['policy.rollback', a.id, 'group-a'],
    ],
  );

  const global = createHarness({ devices: [makeDevice('d1')] });
  const globalCalls = captureAuditCalls(global);
  const globalRequest = newPolicy({ title: 'Global v1', groupId: null, action: 'deny' });
  pub(global.ctx, { ...globalRequest, digest: pre(global.ctx, globalRequest).digest });
  assert.equal(globalCalls.length, 1);
  assert.equal(globalCalls[0][0], 'policy.publish');
  assert.equal(globalCalls[0][3] ?? null, null);
});
