import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '../server/http.mjs';
import { policy, desiredPolicies } from './policy.mjs';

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
