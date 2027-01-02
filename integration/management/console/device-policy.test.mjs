import test from 'node:test';
import assert from 'node:assert/strict';
import { DatabaseSync } from 'node:sqlite';
import { devicePolicy } from './device-policy.mjs';
import { openConsoleGateway } from './gateway.mjs';
import { desiredPolicies } from './policy.mjs';
import { readPolicyDeliveryState } from './policy-delivery-state.mjs';

const ORG = 'org-1';
const FINGERPRINT = 'a'.repeat(64);
const EDIT_VERSION = 'b'.repeat(64);
const BASE_TIME = 1_700_000_000_000;
const TTL_MS = 5 * 60 * 1000;
const UUID = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function setup(initialBinding = {}) {
  const db = new DatabaseSync(':memory:');
  desiredPolicies({ db, organizationId: ORG, groupId: null });
  const clock = { now: BASE_TIME };
  const binding = {
    id: 'device-1',
    site: 'site-alpha',
    generation: 1,
    binding: 'bind-a',
    sequence: 4,
    groupId: 'group-a',
    editVersion: EDIT_VERSION,
    ...initialBinding,
  };
  const audit = [];
  let registryError = null;
  const registry = {
    consolePolicyBinding(id, generation, fingerprint) {
      if (registryError) throw registryError;
      if (fingerprint !== FINGERPRINT) return null;
      if (id !== binding.id || generation !== binding.generation) return null;
      return { ...binding };
    },
  };
  const environment = {
    db,
    config: { organization: { id: ORG } },
    registry,
    get now() { return clock.now; },
    audit: (...args) => audit.push(args),
  };
  return {
    db,
    environment,
    binding,
    clock,
    audit,
    setRegistryError(error) { registryError = error; },
  };
}

function putPolicy(db, {
  id,
  module = 'terminal',
  action = 'allow',
  groupId = null,
  mode = 'enforce',
  enabled = true,
  version = 1,
}) {
  const existing = db.prepare(
    'SELECT 1 AS found FROM console_policies WHERE organization_id = ? AND id = ?',
  ).get(ORG, id);
  if (!existing) {
    db.prepare(`
      INSERT INTO console_policies (organization_id, id, active_version, created_at, updated_at)
      VALUES (?, ?, ?, ?, ?)
    `).run(ORG, id, version, BASE_TIME, BASE_TIME);
  }
  db.prepare(`
    INSERT OR REPLACE INTO console_policy_versions
      (organization_id, policy_id, version, title, module, action, group_id,
       mode, enabled, source, restored_from, created_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, 'console', NULL, ?, 'admin')
  `).run(
    ORG, id, version, `policy-${id}`, module, action, groupId,
    mode, enabled ? 1 : 0, BASE_TIME,
  );
  db.prepare(`
    UPDATE console_policies SET active_version = ?, updated_at = ?
    WHERE organization_id = ? AND id = ?
  `).run(version, BASE_TIME, ORG, id);
}

function pull(ctx) {
  return devicePolicy(ctx.environment, {
    action: 'pull',
    id: ctx.binding.id,
    generation: ctx.binding.generation,
    sequence: ctx.binding.sequence,
  }, FINGERPRINT);
}

function receipt(ctx, delivery, outcome, observations = [], overrides = {}) {
  return devicePolicy(ctx.environment, {
    action: 'receipt',
    id: ctx.binding.id,
    generation: ctx.binding.generation,
    sequence: ctx.binding.sequence,
    deliveryId: delivery.deliveryId,
    revision: delivery.revision,
    outcome,
    observations,
    ...overrides,
  }, FINGERPRINT);
}

function assertCode(fn, status, code) {
  assert.throws(fn, (error) => {
    assert.equal(error.status, status);
    assert.equal(error.code, code);
    return true;
  });
}

test('pull returns only the desired snapshot contract with bounded expiry', () => {
  const ctx = setup();
  putPolicy(ctx.db, {
    id: 'policy-global',
    module: 'clipboard.text-image',
    action: 'allow',
    groupId: null,
    mode: 'recommend',
    version: 3,
  });
  putPolicy(ctx.db, {
    id: 'policy-group-a',
    module: 'terminal',
    action: 'approval_required',
    groupId: 'group-a',
    version: 5,
  });
  putPolicy(ctx.db, {
    id: 'policy-group-b',
    module: 'terminal',
    action: 'deny',
    groupId: 'group-b',
    version: 7,
  });

  const delivery = pull(ctx);
  assert.deepEqual(Object.keys(delivery), [
    'deliveryId', 'revision', 'policies', 'issuedAt', 'expiresAt', 'receipt',
  ]);
  assert.match(delivery.deliveryId, UUID);
  assert.equal(delivery.revision, 1);
  assert.equal(delivery.issuedAt, BASE_TIME);
  assert.equal(delivery.expiresAt, BASE_TIME + TTL_MS);
  assert.equal(delivery.receipt, null);
  assert.ok(delivery.expiresAt - delivery.issuedAt <= TTL_MS);
  assert.deepEqual(delivery.policies, [
    {
      id: 'policy-global',
      module: 'clipboard.text-image',
      action: 'allow',
      mode: 'recommend',
      version: 3,
    },
    {
      id: 'policy-group-a',
      module: 'terminal',
      action: 'approval_required',
      mode: 'enforce',
      version: 5,
    },
  ]);
  assert.equal('signed' in delivery, false);
  assert.equal('enforced' in delivery, false);

  const stored = ctx.db.prepare(`
    SELECT delivery_id AS deliveryId, revision, generation, site, group_id AS groupId,
           edit_version AS editVersion, content_json AS contentJson,
           issued_at AS issuedAt, expires_at AS expiresAt
    FROM console_device_policy_delivery
  `).get();
  assert.equal(stored.deliveryId, delivery.deliveryId);
  assert.equal(stored.revision, 1);
  assert.equal(stored.generation, 1);
  assert.equal(stored.site, 'site-alpha');
  assert.equal(stored.groupId, 'group-a');
  assert.equal(stored.editVersion, EDIT_VERSION);
  assert.equal(stored.contentJson, JSON.stringify(delivery.policies));
  assert.equal(stored.issuedAt, BASE_TIME);
  assert.equal(stored.expiresAt, BASE_TIME + TTL_MS);
  assert.equal(ctx.audit.length, 1);
});

test('pull validates exact keys, fingerprint, binding, generation, and current sequence', () => {
  const ctx = setup();
  assertCode(() => devicePolicy(ctx.environment, {
    action: 'pull',
    id: ctx.binding.id,
    generation: 1,
    sequence: 4,
    groupId: 'group-b',
  }, FINGERPRINT), 400, 'invalid-device-policy');

  assertCode(() => devicePolicy(ctx.environment, {
    action: 'pull', id: ctx.binding.id, generation: 1, sequence: 4,
  }, 'not-a-fingerprint'), 403, 'forbidden');

  assertCode(() => devicePolicy(ctx.environment, {
    action: 'pull', id: ctx.binding.id, generation: 1, sequence: 3,
  }, FINGERPRINT), 409, 'stale-sequence');

  assertCode(() => devicePolicy(ctx.environment, {
    action: 'pull', id: ctx.binding.id, generation: 1, sequence: 5,
  }, FINGERPRINT), 409, 'sequence-mismatch');

  assertCode(() => devicePolicy(ctx.environment, {
    action: 'pull', id: ctx.binding.id, generation: 2, sequence: 4,
  }, FINGERPRINT), 403, 'forbidden');

  ctx.setRegistryError({ status: 404, code: 'not-found' });
  assertCode(() => pull(ctx), 403, 'forbidden');

  ctx.environment.registry = {};
  ctx.setRegistryError(null);
  assertCode(() => pull(ctx), 503, 'unavailable');
});

test('pull is idempotent and revisions advance on change, rollback, disable, and move', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });

  const first = pull(ctx);
  assert.equal(first.revision, 1);
  assert.equal(first.policies.length, 1);
  assert.deepEqual(pull(ctx), first);

  ctx.binding.sequence += 1;
  assert.deepEqual(pull(ctx), first);

  putPolicy(ctx.db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
  const second = pull(ctx);
  assert.equal(second.revision, 2);
  assert.notEqual(second.deliveryId, first.deliveryId);
  assert.equal(second.policies[0].action, 'deny');
  assert.equal(second.policies[0].version, 2);

  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 3 });
  const rolledBack = pull(ctx);
  assert.equal(rolledBack.revision, 3);
  assert.ok(rolledBack.revision > second.revision);
  assert.notEqual(rolledBack.deliveryId, second.deliveryId);
  assert.equal(rolledBack.policies[0].action, 'allow');
  assert.equal(rolledBack.policies[0].version, 3);

  putPolicy(ctx.db, {
    id: 'policy-a', action: 'allow', groupId: 'group-a', enabled: false, version: 4,
  });
  const disabled = pull(ctx);
  assert.equal(disabled.revision, 4);
  assert.ok(disabled.revision > rolledBack.revision);
  assert.deepEqual(disabled.policies, []);
  assert.notEqual(disabled.deliveryId, rolledBack.deliveryId);

  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 5 });
  const reenabled = pull(ctx);
  assert.equal(reenabled.revision, 5);
  assert.equal(reenabled.policies.length, 1);

  ctx.binding.groupId = 'group-b';
  const movedAway = pull(ctx);
  assert.equal(movedAway.revision, 6);
  assert.ok(movedAway.revision > reenabled.revision);
  assert.deepEqual(movedAway.policies, []);
  assert.notEqual(movedAway.deliveryId, reenabled.deliveryId);

  putPolicy(ctx.db, { id: 'policy-b', action: 'deny', groupId: 'group-b', version: 1 });
  ctx.binding.groupId = 'group-c';
  putPolicy(ctx.db, { id: 'policy-c', action: 'allow', groupId: 'group-c', version: 1 });
  const movedAgain = pull(ctx);
  assert.equal(movedAgain.revision, 7);
  assert.deepEqual(movedAgain.policies.map(policy => policy.id), ['policy-c']);

  ctx.binding.generation = 2;
  const nextGeneration = pull(ctx);
  assert.equal(nextGeneration.revision, movedAgain.revision + 1);
  assert.notEqual(nextGeneration.deliveryId, movedAgain.deliveryId);
  const sameBinding = ctx.db.prepare(`
    SELECT generation FROM console_device_policy_delivery WHERE binding = 'bind-a'
  `).get();
  assert.equal(sameBinding.generation, 2);

  ctx.binding.binding = 'bind-b';
  ctx.binding.sequence = 1;
  ctx.binding.groupId = 'group-a';
  const newBinding = pull(ctx);
  assert.equal(newBinding.revision, 1);
  assert.notEqual(newBinding.deliveryId, nextGeneration.deliveryId);
  assert.deepEqual(newBinding.policies.map(policy => policy.id), ['policy-a']);
});

test('expired delivery is reissued with a higher revision and new identity', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const first = pull(ctx);

  ctx.clock.now = first.expiresAt - 1;
  assert.deepEqual(pull(ctx), first);

  ctx.clock.now = first.expiresAt;
  const renewed = pull(ctx);
  assert.equal(renewed.revision, first.revision + 1);
  assert.notEqual(renewed.deliveryId, first.deliveryId);
  assert.equal(renewed.issuedAt, ctx.clock.now);
  assert.equal(renewed.expiresAt, ctx.clock.now + TTL_MS);
  assert.deepEqual(renewed.policies, first.policies);
});

test('receipt lifecycle allows received then one terminal outcome and records immutable rows', () => {
  const ctx = setup();
  putPolicy(ctx.db, {
    id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1,
  });
  const delivery = pull(ctx);

  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]), 409, 'invalid-transition');
  assertCode(() => receipt(ctx, delivery, 'rejected', []), 409, 'invalid-transition');

  const received = receipt(ctx, delivery, 'received', []);
  assert.deepEqual(received, {
    deliveryId: delivery.deliveryId,
    revision: delivery.revision,
    outcome: 'received',
    recordedAt: BASE_TIME,
  });
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'duplicate-receipt');

  const applied = receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(applied.outcome, 'applied');
  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]), 409, 'duplicate-receipt');
  assertCode(() => receipt(ctx, delivery, 'rejected', []), 409, 'duplicate-receipt');
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'duplicate-receipt');

  const receipts = ctx.db.prepare(`
    SELECT outcome, delivery_id AS deliveryId, revision, report_sequence AS reportSequence
    FROM console_device_policy_receipt ORDER BY sequence_id ASC
  `).all().map(row => ({ ...row }));
  assert.deepEqual(receipts, [
    { outcome: 'received', deliveryId: delivery.deliveryId, revision: 1, reportSequence: 4 },
    { outcome: 'applied', deliveryId: delivery.deliveryId, revision: 1, reportSequence: 4 },
  ]);

  const events = ctx.db.prepare(`
    SELECT event, outcome, delivery_id AS deliveryId, revision, rule_count AS ruleCount,
           observation_count AS observationCount
    FROM console_device_policy_event ORDER BY sequence_id ASC
  `).all().map(row => ({ ...row }));
  assert.deepEqual(events, [
    {
      event: 'device-policy.receipt',
      outcome: 'received',
      deliveryId: delivery.deliveryId,
      revision: 1,
      ruleCount: 1,
      observationCount: 0,
    },
    {
      event: 'device-policy.receipt',
      outcome: 'applied',
      deliveryId: delivery.deliveryId,
      revision: 1,
      ruleCount: 1,
      observationCount: 1,
    },
  ]);
  const eventColumns = ctx.db.prepare('PRAGMA table_info(console_device_policy_event)').all()
    .map(column => column.name);
  assert.equal(eventColumns.includes('observations_json'), false);
  assert.equal(eventColumns.includes('policies_json'), false);
  assert.deepEqual(ctx.audit.slice(1).map(entry => entry[2]), [
    'received revision 1', 'applied revision 1',
  ]);
});

test('receipt rejected path and observation validation for applied snapshots', () => {
  const rejectedCtx = setup();
  putPolicy(rejectedCtx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const rejectedDelivery = pull(rejectedCtx);
  receipt(rejectedCtx, rejectedDelivery, 'received', []);
  const rejected = receipt(rejectedCtx, rejectedDelivery, 'rejected', []);
  assert.equal(rejected.outcome, 'rejected');
  assertCode(() => receipt(rejectedCtx, rejectedDelivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]), 409, 'duplicate-receipt');

  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 2 });
  const delivery = pull(ctx);
  receipt(ctx, delivery, 'received', []);

  assertCode(() => receipt(ctx, delivery, 'received', [
    { id: 'policy-a', version: 2, local: 'allow', effective: 'allow' },
  ]), 400, 'invalid-device-policy');

  assertCode(() => receipt(ctx, delivery, 'applied', []), 409, 'observation-mismatch');
  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]), 409, 'observation-mismatch');
  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 2, local: 'allow', effective: 'allow' },
    { id: 'policy-extra', version: 1, local: 'allow', effective: 'allow' },
  ]), 409, 'observation-mismatch');
  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 2, local: 'deny', effective: 'allow' },
  ]), 400, 'invalid-device-policy');
  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 2, local: 'allow', effective: 'bogus' },
  ]), 400, 'invalid-device-policy');
  assertCode(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 2, local: 'allow', effective: 'allow', extra: true },
  ]), 400, 'invalid-device-policy');

  const applied = receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 2, local: 'deny', effective: 'deny' },
  ]);
  assert.equal(applied.outcome, 'applied');
});

test('pull reports latest receipt status for the current delivery without side effects', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const delivery = pull(ctx);
  assert.deepEqual(Object.keys(delivery), [
    'deliveryId', 'revision', 'policies', 'issuedAt', 'expiresAt', 'receipt',
  ]);
  assert.equal(delivery.receipt, null);

  const count = table => ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  receipt(ctx, delivery, 'received', []);
  const afterReceivedAudit = ctx.audit.length;
  const afterReceived = pull(ctx);
  assert.deepEqual(afterReceived, { ...delivery, receipt: 'received' });
  assert.equal(ctx.audit.length, afterReceivedAudit);
  assert.equal(count('console_device_policy_delivery'), 1);
  assert.equal(count('console_device_policy_receipt'), 1);
  assert.equal(count('console_device_policy_event'), 1);

  receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  const afterAppliedAudit = ctx.audit.length;
  const afterApplied = pull(ctx);
  assert.deepEqual(afterApplied, { ...delivery, receipt: 'applied' });
  assert.equal(ctx.audit.length, afterAppliedAudit);
  assert.equal(count('console_device_policy_delivery'), 1);
  assert.equal(count('console_device_policy_receipt'), 2);
  assert.equal(count('console_device_policy_event'), 2);
});

test('pull distinguishes rejected status and carries persisted acknowledgements across sequence advances', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const delivery = pull(ctx);
  receipt(ctx, delivery, 'received', []);
  receipt(ctx, delivery, 'rejected', []);
  const auditCount = ctx.audit.length;
  const rejected = pull(ctx);
  assert.equal(rejected.receipt, 'rejected');
  assert.notEqual(rejected.receipt, 'applied');
  assert.equal(ctx.audit.length, auditCount);

  const sequenceCtx = setup();
  putPolicy(sequenceCtx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const first = pull(sequenceCtx);
  receipt(sequenceCtx, first, 'received', []);
  sequenceCtx.binding.sequence += 1;
  const afterSequence = pull(sequenceCtx);
  assert.equal(afterSequence.deliveryId, first.deliveryId);
  assert.equal(afterSequence.revision, first.revision);
  assert.equal(afterSequence.receipt, 'received');
  const applied = receipt(sequenceCtx, afterSequence, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(applied.outcome, 'applied');
  assert.deepEqual(pull(sequenceCtx), { ...first, receipt: 'applied' });
});

test('sequence refresh reuses the delivery and reports prior acknowledgements without duplicating them', () => {
  const ctx = setup({ sequence: 1 });
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const first = pull(ctx);
  assert.equal(first.receipt, null);

  const received = receipt(ctx, first, 'received', []);
  assert.equal(received.outcome, 'received');
  assert.deepEqual(pull(ctx), { ...first, receipt: 'received' });

  ctx.binding.sequence = 2;
  const refreshed = pull(ctx);
  assert.equal(refreshed.deliveryId, first.deliveryId);
  assert.equal(refreshed.revision, first.revision);
  assert.equal(refreshed.receipt, 'received');
  assert.deepEqual(refreshed, { ...first, receipt: 'received' });

  const auditCount = ctx.audit.length;
  assertCode(() => receipt(ctx, refreshed, 'received', []), 409, 'duplicate-receipt');
  assert.equal(ctx.audit.length, auditCount);
  assert.deepEqual(ctx.db.prepare(`
    SELECT outcome, report_sequence AS reportSequence
    FROM console_device_policy_receipt ORDER BY sequence_id ASC
  `).all().map(row => ({ ...row })), [
    { outcome: 'received', reportSequence: 1 },
  ]);

  assertCode(() => devicePolicy(ctx.environment, {
    action: 'pull',
    id: ctx.binding.id,
    generation: ctx.binding.generation,
    sequence: 1,
  }, FINGERPRINT), 409, 'stale-sequence');
  assertCode(() => receipt(ctx, refreshed, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ], { sequence: 1 }), 409, 'stale-sequence');

  const applied = receipt(ctx, refreshed, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(applied.outcome, 'applied');
  assert.deepEqual(pull(ctx), { ...first, receipt: 'applied' });

  ctx.binding.sequence = 3;
  const nextRefresh = pull(ctx);
  assert.equal(nextRefresh.deliveryId, first.deliveryId);
  assert.equal(nextRefresh.revision, first.revision);
  assert.equal(nextRefresh.receipt, 'applied');
  assertCode(() => receipt(ctx, nextRefresh, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]), 409, 'duplicate-receipt');
  assertCode(() => receipt(ctx, nextRefresh, 'received', []), 409, 'duplicate-receipt');
  assertCode(() => receipt(ctx, nextRefresh, 'rejected', []), 409, 'duplicate-receipt');
  assert.equal(ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM console_device_policy_receipt
  `).get().count, 2);
  assert.equal(ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM console_device_policy_event
  `).get().count, 2);

  putPolicy(ctx.db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
  const changed = pull(ctx);
  assert.equal(changed.revision, first.revision + 1);
  assert.notEqual(changed.deliveryId, first.deliveryId);
  assert.equal(changed.receipt, null);
});

test('pull rejects persisted acknowledgement sequences that are future or non-positive', () => {
  const sequenceCases = [
    ['future', 5],
    ['zero', 0],
    ['negative', -1],
  ];
  for (const [, persistedSequence] of sequenceCases) {
    const ctx = setup();
    putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    const delivery = pull(ctx);
    receipt(ctx, delivery, 'received', []);
    assert.equal(pull(ctx).receipt, 'received');
    ctx.db.prepare(
      'UPDATE console_device_policy_receipt SET report_sequence = ?',
    ).run(persistedSequence);
    assertCode(() => receipt(ctx, delivery, 'applied', [
      { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
    ]), 409, 'invalid-transition');
    assert.equal(ctx.db.prepare(`
      SELECT COUNT(*) AS count FROM console_device_policy_receipt
    `).get().count, 1);
    const after = pull(ctx);
    assert.notEqual(after.deliveryId, delivery.deliveryId);
    assert.equal(after.revision, delivery.revision + 1);
    assert.equal(after.receipt, null);
    assert.deepEqual(after.policies, delivery.policies);
    assert.deepEqual(pull(ctx), after);
    assert.equal(ctx.db.prepare(`
      SELECT COUNT(*) AS count FROM console_device_policy_receipt
    `).get().count, 1);
    receipt(ctx, after, 'received', []);
    assert.deepEqual(pull(ctx), { ...after, receipt: 'received' });
  }
});

test('pull returns null receipt for renewed, moved, generation, binding, and new snapshots', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const first = pull(ctx);
  receipt(ctx, first, 'received', []);
  receipt(ctx, first, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(pull(ctx).receipt, 'applied');

  putPolicy(ctx.db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
  const changed = pull(ctx);
  assert.equal(changed.revision, first.revision + 1);
  assert.notEqual(changed.deliveryId, first.deliveryId);
  assert.equal(changed.receipt, null);

  receipt(ctx, changed, 'received', []);
  assert.equal(pull(ctx).receipt, 'received');
  ctx.binding.groupId = 'group-b';
  const moved = pull(ctx);
  assert.equal(moved.revision, changed.revision + 1);
  assert.notEqual(moved.deliveryId, changed.deliveryId);
  assert.equal(moved.receipt, null);

  receipt(ctx, moved, 'received', []);
  ctx.binding.generation = 2;
  const nextGeneration = pull(ctx);
  assert.equal(nextGeneration.revision, moved.revision + 1);
  assert.notEqual(nextGeneration.deliveryId, moved.deliveryId);
  assert.equal(nextGeneration.receipt, null);

  receipt(ctx, nextGeneration, 'received', []);
  ctx.binding.binding = 'bind-b';
  ctx.binding.sequence = 1;
  const nextBinding = pull(ctx);
  assert.equal(nextBinding.revision, 1);
  assert.notEqual(nextBinding.deliveryId, nextGeneration.deliveryId);
  assert.equal(nextBinding.receipt, null);

  receipt(ctx, nextBinding, 'received', []);
  ctx.clock.now = nextBinding.expiresAt;
  const renewed = pull(ctx);
  assert.equal(renewed.revision, nextBinding.revision + 1);
  assert.notEqual(renewed.deliveryId, nextBinding.deliveryId);
  assert.equal(renewed.receipt, null);
});

test('pull fails closed and rotates corrupt receipt records while preserving audit history', () => {
  const corrupt = (mutate) => {
    const ctx = setup();
    putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    const delivery = pull(ctx);
    receipt(ctx, delivery, 'received', []);
    assert.equal(pull(ctx).receipt, 'received');
    mutate(ctx.db);
    const count = table => ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
    const receiptCount = count('console_device_policy_receipt');
    const eventCount = count('console_device_policy_event');
    const auditCount = ctx.audit.length;

    assertCode(() => receipt(ctx, delivery, 'applied', [
      { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
    ]), 409, 'invalid-transition');
    assert.equal(count('console_device_policy_receipt'), receiptCount);
    assert.equal(count('console_device_policy_event'), eventCount);
    assert.equal(ctx.audit.length, auditCount);

    const after = pull(ctx);
    assert.notEqual(after.deliveryId, delivery.deliveryId);
    assert.equal(after.revision, delivery.revision + 1);
    assert.equal(after.receipt, null);
    assert.deepEqual(after.policies, delivery.policies);
    assert.equal(count('console_device_policy_receipt'), receiptCount);
    assert.equal(count('console_device_policy_event'), eventCount);
    assert.equal(count('console_device_policy_delivery'), 1);
    assert.equal(ctx.audit.length, auditCount + 1);
    assert.deepEqual(pull(ctx), after);
    assert.equal(ctx.db.prepare(`
      SELECT COUNT(*) AS count FROM console_device_policy_receipt WHERE delivery_id = ?
    `).get(delivery.deliveryId).count, receiptCount);

    receipt(ctx, after, 'received', []);
    assert.deepEqual(pull(ctx), { ...after, receipt: 'received' });
    const applied = receipt(ctx, after, 'applied', [
      { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
    ]);
    assert.equal(applied.outcome, 'applied');
    assert.deepEqual(pull(ctx), { ...after, receipt: 'applied' });
  };

  const updates = [
    ['generation', 'UPDATE console_device_policy_receipt SET generation = 2'],
    ['site', "UPDATE console_device_policy_receipt SET site = 'site-beta'"],
    ['group', "UPDATE console_device_policy_receipt SET group_id = 'group-b'"],
    ['editVersion', `UPDATE console_device_policy_receipt SET edit_version = '${'c'.repeat(64)}'`],
    ['policies', "UPDATE console_device_policy_receipt SET policies_json = '[]'"],
    ['revision', 'UPDATE console_device_policy_receipt SET revision = 2'],
    ['sequence', 'UPDATE console_device_policy_receipt SET report_sequence = 5'],
  ];
  for (const [, sql] of updates) {
    corrupt(db => db.exec(sql));
  }

  corrupt(db => {
    db.exec(`
      UPDATE console_device_policy_receipt
      SET recorded_at = (SELECT issued_at FROM console_device_policy_delivery) - 1
    `);
  });
  corrupt(db => db.exec('UPDATE console_device_policy_receipt SET recorded_at = 1700000000001'));
  corrupt(db => db.exec("UPDATE console_device_policy_receipt SET observations_json = '{}'"));
  corrupt(db => db.exec("UPDATE console_device_policy_receipt SET observations_json = 'null'"));
  corrupt(db => db.exec(`
    UPDATE console_device_policy_receipt
    SET observations_json = '[{"id":"policy-a","version":1,"local":"allow","effective":"allow"}]'
  `));

  corrupt((db) => {
    db.exec('PRAGMA ignore_check_constraints = ON');
    db.exec("UPDATE console_device_policy_receipt SET outcome = 'bogus'");
    db.exec('PRAGMA ignore_check_constraints = OFF');
  });
});

test('receipt verifies current binding scope, snapshot, sequence, and deadline', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  let delivery = pull(ctx);

  assertCode(() => receipt(ctx, delivery, 'received', [], {
    deliveryId: '00000000-0000-4000-8000-000000000000',
  }), 409, 'stale-delivery');
  assertCode(() => receipt(ctx, delivery, 'received', [], {
    revision: 2,
  }), 409, 'stale-revision');

  ctx.binding.sequence += 1;
  assertCode(() => receipt(ctx, delivery, 'received', [], {
    sequence: ctx.binding.sequence - 1,
  }), 409, 'stale-sequence');

  ctx.binding.editVersion = 'c'.repeat(64);
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'stale-scope');
  ctx.binding.editVersion = EDIT_VERSION;

  ctx.binding.site = 'site-beta';
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'stale-scope');
  ctx.binding.site = 'site-alpha';

  ctx.binding.groupId = 'group-b';
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'stale-scope');
  ctx.binding.groupId = 'group-a';

  ctx.binding.generation = 2;
  assertCode(() => receipt(ctx, delivery, 'received', [], {
    generation: 1,
  }), 403, 'forbidden');
  assertCode(() => receipt(ctx, delivery, 'received', [], {
    generation: 2,
  }), 409, 'stale-scope');
  ctx.binding.generation = 1;

  ctx.binding.binding = 'bind-b';
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'stale-delivery');
  ctx.binding.binding = 'bind-a';

  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 2 });
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'stale-delivery');

  delivery = pull(ctx);
  ctx.clock.now = delivery.expiresAt;
  assertCode(() => receipt(ctx, delivery, 'received', []), 409, 'delivery-expired');

  ctx.clock.now = BASE_TIME + 1000;
  assertCode(() => devicePolicy(ctx.environment, {
    action: 'receipt',
    id: ctx.binding.id,
    generation: ctx.binding.generation,
    sequence: ctx.binding.sequence,
    deliveryId: delivery.deliveryId,
    revision: delivery.revision,
    outcome: 'received',
    observations: [],
  }, 'd'.repeat(64)), 403, 'forbidden');

  const received = receipt(ctx, delivery, 'received', []);
  assert.equal(received.outcome, 'received');
});

test('full empty snapshot deliveries require a true matching delivery', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const nonEmpty = pull(ctx);

  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', enabled: false, version: 2 });
  assertCode(() => receipt(ctx, nonEmpty, 'applied', []), 409, 'stale-delivery');

  const empty = pull(ctx);
  assert.deepEqual(empty.policies, []);
  assert.equal(empty.revision, nonEmpty.revision + 1);

  receipt(ctx, empty, 'received', []);
  assertCode(() => receipt(ctx, empty, 'applied', [
    { id: 'policy-a', version: 2, local: 'allow', effective: 'allow' },
  ]), 409, 'observation-mismatch');
  const applied = receipt(ctx, empty, 'applied', []);
  assert.equal(applied.outcome, 'applied');
  assert.equal(applied.deliveryId, empty.deliveryId);
});

test('receipt and sanitized event persist atomically', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const delivery = pull(ctx);
  receipt(ctx, delivery, 'received', []);

  ctx.db.exec(`
    CREATE TRIGGER fail_event BEFORE INSERT ON console_device_policy_event
    BEGIN
      SELECT RAISE(ABORT, 'event-fail');
    END;
  `);
  const auditCount = ctx.audit.length;
  assert.throws(() => receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]));
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS count FROM console_device_policy_receipt').get().count, 1);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS count FROM console_device_policy_event').get().count, 1);
  assert.equal(ctx.audit.length, auditCount);

  ctx.db.exec('DROP TRIGGER fail_event');
  const applied = receipt(ctx, delivery, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(applied.outcome, 'applied');
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS count FROM console_device_policy_receipt').get().count, 2);
  assert.equal(ctx.db.prepare('SELECT COUNT(*) AS count FROM console_device_policy_event').get().count, 2);
});

test('ignored delivery insert or upsert reports unavailable without audit', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const first = pull(ctx);
  putPolicy(ctx.db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
  const auditCount = ctx.audit.length;
  ctx.db.exec(`
    CREATE TEMP TRIGGER ignore_delivery BEFORE INSERT ON main.console_device_policy_delivery
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertCode(() => pull(ctx), 503, 'unavailable');
  const stored = ctx.db.prepare(`
    SELECT delivery_id AS deliveryId, revision FROM console_device_policy_delivery
    WHERE binding = 'bind-a'
  `).get();
  assert.equal(stored.deliveryId, first.deliveryId);
  assert.equal(stored.revision, 1);
  assert.equal(ctx.audit.length, auditCount);

  ctx.binding.binding = 'bind-b';
  assertCode(() => pull(ctx), 503, 'unavailable');
  assert.equal(ctx.db.prepare(`
    SELECT COUNT(*) AS count FROM console_device_policy_delivery WHERE binding = 'bind-b'
  `).get().count, 0);
  assert.equal(ctx.audit.length, auditCount);

  ctx.db.exec('DROP TRIGGER temp.ignore_delivery');
  const inserted = pull(ctx);
  assert.equal(inserted.revision, 1);
  assert.equal(inserted.policies[0].action, 'deny');
  assert.equal(ctx.audit.length, auditCount + 1);
});

test('ignored receipt write reports unavailable without audit', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const delivery = pull(ctx);
  const auditCount = ctx.audit.length;
  const count = table => ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  ctx.db.exec(`
    CREATE TEMP TRIGGER ignore_receipt BEFORE INSERT ON main.console_device_policy_receipt
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertCode(() => receipt(ctx, delivery, 'received', []), 503, 'unavailable');
  assert.equal(count('console_device_policy_receipt'), 0);
  assert.equal(count('console_device_policy_event'), 0);
  assert.equal(ctx.audit.length, auditCount);

  ctx.db.exec('DROP TRIGGER temp.ignore_receipt');
  const received = receipt(ctx, delivery, 'received', []);
  assert.equal(received.outcome, 'received');
  assert.equal(count('console_device_policy_receipt'), 1);
  assert.equal(count('console_device_policy_event'), 1);
  assert.equal(ctx.audit.length, auditCount + 1);
});

test('ignored event write rolls back the receipt without audit', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  const delivery = pull(ctx);
  const auditCount = ctx.audit.length;
  const count = table => ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  ctx.db.exec(`
    CREATE TEMP TRIGGER ignore_event BEFORE INSERT ON main.console_device_policy_event
    BEGIN
      SELECT RAISE(IGNORE);
    END;
  `);

  assertCode(() => receipt(ctx, delivery, 'received', []), 503, 'unavailable');
  assert.equal(count('console_device_policy_receipt'), 0);
  assert.equal(count('console_device_policy_event'), 0);
  assert.equal(ctx.audit.length, auditCount);

  ctx.db.exec('DROP TRIGGER temp.ignore_event');
  const received = receipt(ctx, delivery, 'received', []);
  assert.equal(received.outcome, 'received');
  assert.equal(count('console_device_policy_receipt'), 1);
  assert.equal(count('console_device_policy_event'), 1);
  assert.equal(ctx.audit.length, auditCount + 1);
});

test('device policy savepoints nest in caller transactions and roll back cleanly with audit', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', groupId: 'group-a', version: 1 });
  ctx.db.exec('CREATE TABLE test_audit (id INTEGER PRIMARY KEY AUTOINCREMENT, event TEXT NOT NULL)');
  ctx.db.exec('CREATE TABLE test_marker (id INTEGER PRIMARY KEY AUTOINCREMENT)');
  let failAudit = false;
  ctx.environment.audit = (event) => {
    if (failAudit) throw new Error('audit-fail');
    ctx.db.prepare('INSERT INTO test_audit (event) VALUES (?)').run(event);
  };
  const count = table => ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;

  ctx.db.exec('BEGIN IMMEDIATE');
  ctx.db.prepare('INSERT INTO test_marker DEFAULT VALUES').run();
  const first = pull(ctx);
  assert.equal(first.revision, 1);
  assert.equal(count('console_device_policy_delivery'), 1);
  assert.equal(count('test_audit'), 1);
  assert.equal(count('test_marker'), 1);
  ctx.db.exec('ROLLBACK');

  const policyTables = ctx.db.prepare(`
    SELECT name FROM sqlite_schema
    WHERE type = 'table' AND name IN (
      'console_device_policy_delivery',
      'console_device_policy_receipt',
      'console_device_policy_event'
    )
    ORDER BY name
  `).all().map(row => row.name);
  assert.deepEqual(policyTables, []);
  assert.equal(count('test_audit'), 0);
  assert.equal(count('test_marker'), 0);
  ctx.db.exec('BEGIN IMMEDIATE');
  assert.equal(ctx.db.prepare('SELECT 1 AS ok').get().ok, 1);
  ctx.db.exec('COMMIT');

  const baseline = pull(ctx);
  assert.equal(baseline.revision, 1);
  assert.equal(count('console_device_policy_delivery'), 1);
  assert.equal(count('test_audit'), 1);

  putPolicy(ctx.db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
  failAudit = true;
  ctx.db.exec('BEGIN IMMEDIATE');
  ctx.db.prepare('INSERT INTO test_marker DEFAULT VALUES').run();
  assert.throws(() => pull(ctx), /audit-fail/);
  assert.equal(count('console_device_policy_delivery'), 1);
  assert.equal(count('test_audit'), 1);
  assert.equal(count('test_marker'), 1);
  assert.equal(count('console_device_policy_receipt'), 0);
  assert.equal(count('console_device_policy_event'), 0);
  const stored = ctx.db.prepare(`
    SELECT delivery_id AS deliveryId, revision FROM console_device_policy_delivery
  `).get();
  assert.equal(stored.deliveryId, baseline.deliveryId);
  assert.equal(stored.revision, 1);
  assert.equal(ctx.db.prepare('SELECT 1 AS ok').get().ok, 1);

  failAudit = false;
  const second = pull(ctx);
  assert.equal(second.revision, 2);
  assert.equal(second.policies[0].action, 'deny');
  ctx.db.exec('COMMIT');
  assert.equal(count('console_device_policy_delivery'), 1);
  assert.equal(count('test_audit'), 2);
  assert.equal(count('test_marker'), 1);

  failAudit = true;
  ctx.db.exec('BEGIN IMMEDIATE');
  ctx.db.prepare('INSERT INTO test_marker DEFAULT VALUES').run();
  assert.throws(() => receipt(ctx, second, 'received', []), /audit-fail/);
  assert.equal(count('console_device_policy_receipt'), 0);
  assert.equal(count('console_device_policy_event'), 0);
  assert.equal(count('test_audit'), 2);
  assert.equal(count('test_marker'), 2);
  assert.equal(ctx.db.prepare('SELECT 1 AS ok').get().ok, 1);

  failAudit = false;
  const received = receipt(ctx, second, 'received', []);
  assert.equal(received.outcome, 'received');
  ctx.db.exec('COMMIT');
  assert.equal(count('console_device_policy_receipt'), 1);
  assert.equal(count('console_device_policy_event'), 1);
  assert.equal(count('test_audit'), 3);
  assert.equal(count('test_marker'), 2);
});

test('real gateway trusted transactions keep pulls, receipts, and audit atomic', () => {
  const binding = {
    id: 'device-1',
    site: 'site-alpha',
    generation: 1,
    binding: 'bind-a',
    sequence: 4,
    groupId: 'group-a',
    editVersion: EDIT_VERSION,
  };
  const registry = {
    consolePolicyBinding(id, generation, fingerprint) {
      if (fingerprint !== FINGERPRINT) return null;
      if (id !== binding.id || generation !== binding.generation) return null;
      return { ...binding };
    },
  };
  const config = {
    organization: { id: ORG },
    origin: 'https://console.example',
    db: ':memory:',
  };
  const gateway = openConsoleGateway({ auth: {}, registry, config });
  try {
    gateway.withDatabase(db => {
      desiredPolicies({ db, organizationId: ORG, groupId: null });
      putPolicy(db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    });
    const count = table => gateway.withDatabase(
      db => db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count,
    );
    const auditEvents = () => gateway.withDatabase(
      db => db.prepare('SELECT event FROM console_audit ORDER BY id ASC').all()
        .map(row => ({ ...row })),
    );
    const runPolicy = (body) => gateway.runTransaction(({ db, now }) => devicePolicy({
      db,
      registry,
      config,
      now,
      audit: gateway.trustedAudit(db, config, FINGERPRINT, now),
    }, body, FINGERPRINT));
    const runPull = () => runPolicy({
      action: 'pull',
      id: binding.id,
      generation: binding.generation,
      sequence: binding.sequence,
    });
    const runReceipt = (delivery, outcome, observations = []) => runPolicy({
      action: 'receipt',
      id: binding.id,
      generation: binding.generation,
      sequence: binding.sequence,
      deliveryId: delivery.deliveryId,
      revision: delivery.revision,
      outcome,
      observations,
    });

    const first = runPull();
    assert.equal(first.revision, 1);
    assert.equal(count('console_device_policy_delivery'), 1);
    assert.deepEqual(auditEvents(), [{ event: 'device-policy.delivered' }]);

    gateway.withDatabase(db => {
      putPolicy(db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
      db.exec(`
        CREATE TRIGGER fail_delivered_audit BEFORE INSERT ON console_audit
        WHEN NEW.event = 'device-policy.delivered'
        BEGIN
          SELECT RAISE(ABORT, 'audit-fail');
        END;
      `);
    });
    assert.throws(runPull, /audit-fail/);
    assert.equal(count('console_device_policy_delivery'), 1);
    assert.deepEqual(auditEvents(), [{ event: 'device-policy.delivered' }]);
    const unchanged = gateway.withDatabase(db => ({
      ...db.prepare(`
        SELECT delivery_id AS deliveryId, revision FROM console_device_policy_delivery
      `).get(),
    }));
    assert.equal(unchanged.deliveryId, first.deliveryId);
    assert.equal(unchanged.revision, 1);

    gateway.withDatabase(db => db.exec('DROP TRIGGER fail_delivered_audit'));
    const second = runPull();
    assert.equal(second.revision, 2);
    assert.equal(second.policies[0].action, 'deny');
    assert.deepEqual(auditEvents(), [
      { event: 'device-policy.delivered' },
      { event: 'device-policy.delivered' },
    ]);

    gateway.withDatabase(db => db.exec(`
      CREATE TRIGGER fail_receipt_audit BEFORE INSERT ON console_audit
      WHEN NEW.event = 'device-policy.receipt'
      BEGIN
        SELECT RAISE(ABORT, 'audit-fail');
      END;
    `));
    assert.throws(() => runReceipt(second, 'received', []), /audit-fail/);
    assert.equal(count('console_device_policy_receipt'), 0);
    assert.equal(count('console_device_policy_event'), 0);
    assert.deepEqual(auditEvents(), [
      { event: 'device-policy.delivered' },
      { event: 'device-policy.delivered' },
    ]);

    gateway.withDatabase(db => db.exec('DROP TRIGGER fail_receipt_audit'));
    const received = runReceipt(second, 'received', []);
    assert.equal(received.outcome, 'received');
    assert.equal(count('console_device_policy_receipt'), 1);
    assert.equal(count('console_device_policy_event'), 1);
    assert.deepEqual(auditEvents(), [
      { event: 'device-policy.delivered' },
      { event: 'device-policy.delivered' },
      { event: 'device-policy.receipt' },
    ]);
  } finally {
    gateway.close();
  }
});

test('readPolicyDeliveryState reports every state read-only and fails closed for invalid inputs', () => {
  const ctx = setup();
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const policies = () => desiredPolicies({
    db: ctx.db, organizationId: ORG, groupId: ctx.binding.groupId,
  });
  const state = (now = ctx.clock.now) => readPolicyDeliveryState({
    db: ctx.db, organization: ORG, record: ctx.binding, policies: policies(), now,
  });
  const count = table => ctx.db.prepare(`SELECT COUNT(*) AS count FROM ${table}`).get().count;
  const snapshot = () => [
    count('console_device_policy_delivery'),
    count('console_device_policy_receipt'),
    count('console_device_policy_event'),
  ];

  pull(ctx);
  assert.equal(state(), 'pending');
  ctx.db.prepare('DELETE FROM console_device_policy_delivery').run();
  assert.equal(state(), 'pending');
  const fresh = pull(ctx);
  const before = snapshot();
  const auditCount = ctx.audit.length;
  assert.equal(state(), 'pending');
  assert.equal(state(), 'pending');
  assert.deepEqual(snapshot(), before);
  assert.equal(ctx.audit.length, auditCount);

  receipt(ctx, fresh, 'received', []);
  const receivedAudits = ctx.audit.length;
  assert.equal(state(), 'received');
  assert.equal(state(), 'received');
  assert.deepEqual(snapshot(), [1, 1, 1]);
  assert.equal(ctx.audit.length, receivedAudits);

  receipt(ctx, fresh, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(state(), 'applied');
  assert.equal(state(), 'applied');
  assert.deepEqual(snapshot(), [1, 2, 2]);

  const rejectedCtx = setup();
  putPolicy(rejectedCtx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const rejectedDelivery = pull(rejectedCtx);
  receipt(rejectedCtx, rejectedDelivery, 'received', []);
  receipt(rejectedCtx, rejectedDelivery, 'rejected', []);
  assert.equal(readPolicyDeliveryState({
    db: rejectedCtx.db,
    organization: ORG,
    record: rejectedCtx.binding,
    policies: desiredPolicies({
      db: rejectedCtx.db, organizationId: ORG, groupId: rejectedCtx.binding.groupId,
    }),
    now: rejectedCtx.clock.now,
  }), 'rejected');

  assert.equal(readPolicyDeliveryState({
    db: ctx.db, organization: ORG, record: ctx.binding, policies: policies(), now: -1,
  }), 'unverified');
  assert.equal(readPolicyDeliveryState({
    db: ctx.db,
    organization: ORG,
    record: { ...ctx.binding, id: 'bad id' },
    policies: policies(),
    now: ctx.clock.now,
  }), 'unverified');
  assert.equal(readPolicyDeliveryState({
    db: { prepare() { throw new Error('db-fail'); } },
    organization: ORG,
    record: ctx.binding,
    policies: policies(),
    now: ctx.clock.now,
  }), 'unverified');
  assert.equal(readPolicyDeliveryState({
    db: null,
    organization: ORG,
    record: ctx.binding,
    policies: policies(),
    now: ctx.clock.now,
  }), 'unverified');
  assert.equal(readPolicyDeliveryState({
    db: ctx.db,
    organization: ORG,
    record: ctx.binding,
    policies: {},
    now: ctx.clock.now,
  }), 'unverified');
});

test('persisted applied observations must strictly cover the delivered snapshot', () => {
  const valid = [{ id: 'policy-a', version: 1, local: 'allow', effective: 'allow' }];
  const cases = [
    ['not-json', '{'],
    ['not-array', JSON.stringify({ id: 'policy-a', version: 1, local: 'allow', effective: 'allow' })],
    ['missing', '[]'],
    ['wrong-version', JSON.stringify([{ id: 'policy-a', version: 2, local: 'allow', effective: 'allow' }])],
    ['unknown-id', JSON.stringify([{ id: 'policy-b', version: 1, local: 'allow', effective: 'allow' }])],
    ['extra-key', JSON.stringify([{
      id: 'policy-a', version: 1, local: 'allow', effective: 'allow', extra: true,
    }])],
    ['bad-local', JSON.stringify([{ id: 'policy-a', version: 1, local: 'maybe', effective: 'allow' }])],
    ['bad-effective', JSON.stringify([{ id: 'policy-a', version: 1, local: 'allow', effective: 'bogus' }])],
    ['deny-mismatch', JSON.stringify([{ id: 'policy-a', version: 1, local: 'deny', effective: 'allow' }])],
    ['duplicate', JSON.stringify([
      { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
      { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
    ])],
  ];
  for (const [name, observationsJson] of cases) {
    const ctx = setup();
    putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    const delivery = pull(ctx);
    receipt(ctx, delivery, 'received', []);
    receipt(ctx, delivery, 'applied', valid);
    ctx.db.prepare(`
      UPDATE console_device_policy_receipt SET observations_json = ? WHERE outcome = 'applied'
    `).run(observationsJson);
    const policies = desiredPolicies({
      db: ctx.db, organizationId: ORG, groupId: ctx.binding.groupId,
    });
    assert.equal(readPolicyDeliveryState({
      db: ctx.db, organization: ORG, record: ctx.binding, policies, now: ctx.clock.now,
    }), 'unverified', name);
    assertCode(() => receipt(ctx, delivery, 'rejected', []), 409, 'invalid-transition');
  }
});

test('receipt chain validation rejects damaged prior outcomes before any terminal transition', () => {
  const setupApplied = () => {
    const ctx = setup();
    putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    const delivery = pull(ctx);
    receipt(ctx, delivery, 'received', []);
    receipt(ctx, delivery, 'applied', [
      { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
    ]);
    return { ctx, delivery };
  };
  const state = (ctx) => readPolicyDeliveryState({
    db: ctx.db,
    organization: ORG,
    record: ctx.binding,
    policies: desiredPolicies({
      db: ctx.db, organizationId: ORG, groupId: ctx.binding.groupId,
    }),
    now: ctx.clock.now,
  });
  const assertUnverifiedAndRotates = (ctx, delivery) => {
    assert.equal(state(ctx), 'unverified');
    assertCode(() => receipt(ctx, delivery, 'rejected', []), 409, 'invalid-transition');
    const rotated = pull(ctx);
    assert.notEqual(rotated.deliveryId, delivery.deliveryId);
    assert.equal(rotated.revision, delivery.revision + 1);
    assert.equal(rotated.receipt, null);
    assert.deepEqual(pull(ctx), rotated);
  };

  {
    const { ctx, delivery } = setupApplied();
    ctx.db.prepare("DELETE FROM console_device_policy_receipt WHERE outcome = 'received'").run();
    assertUnverifiedAndRotates(ctx, delivery);
  }
  {
    const { ctx, delivery } = setupApplied();
    ctx.db.exec(`
      INSERT INTO console_device_policy_receipt
        (organization_id, device_id, binding, generation, site, group_id, edit_version,
         delivery_id, revision, report_sequence, outcome, observations_json, policies_json,
         recorded_at)
      SELECT organization_id, device_id, binding, generation, site, group_id, edit_version,
             delivery_id, revision, report_sequence, 'rejected', '[]', policies_json,
             recorded_at
      FROM console_device_policy_receipt WHERE outcome = 'applied'
    `);
    assertUnverifiedAndRotates(ctx, delivery);
  }
  {
    const { ctx, delivery } = setupApplied();
    ctx.db.prepare(`
      UPDATE console_device_policy_receipt SET report_sequence = 3 WHERE outcome = 'applied'
    `).run();
    assertUnverifiedAndRotates(ctx, delivery);
  }
  {
    const ctx = setup();
    putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    const delivery = pull(ctx);
    receipt(ctx, delivery, 'received', []);
    receipt(ctx, delivery, 'rejected', []);
    ctx.db.prepare("DELETE FROM console_device_policy_receipt WHERE outcome = 'received'").run();
    assertUnverifiedAndRotates(ctx, delivery);
  }
});

test('malformed delivery evidence is unverified and rotates safely on pull', () => {
  const updates = [
    'UPDATE console_device_policy_delivery SET expires_at = expires_at + 1',
    'UPDATE console_device_policy_delivery SET expires_at = issued_at',
    "UPDATE console_device_policy_delivery SET delivery_id = 'not-a-uuid'",
  ];
  for (const sql of updates) {
    const ctx = setup();
    putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
    const delivery = pull(ctx);
    ctx.db.exec(sql);
    const policies = desiredPolicies({
      db: ctx.db, organizationId: ORG, groupId: ctx.binding.groupId,
    });
    assert.equal(readPolicyDeliveryState({
      db: ctx.db, organization: ORG, record: ctx.binding, policies, now: ctx.clock.now,
    }), 'unverified');
    const rotated = pull(ctx);
    assert.notEqual(rotated.deliveryId, delivery.deliveryId);
    assert.equal(rotated.revision, delivery.revision + 1);
    assert.equal(rotated.receipt, null);
    assert.deepEqual(pull(ctx), rotated);
  }
});

test('rollbacks and newer sequences preserve only matching delivery acknowledgements', () => {
  const ctx = setup({ sequence: 1 });
  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 1 });
  const first = pull(ctx);
  receipt(ctx, first, 'received', []);
  receipt(ctx, first, 'applied', [
    { id: 'policy-a', version: 1, local: 'allow', effective: 'allow' },
  ]);
  assert.equal(pull(ctx).receipt, 'applied');

  putPolicy(ctx.db, { id: 'policy-a', action: 'deny', groupId: 'group-a', version: 2 });
  const second = pull(ctx);
  assert.equal(second.revision, first.revision + 1);
  assert.equal(second.receipt, null);
  receipt(ctx, second, 'received', []);
  assert.equal(pull(ctx).receipt, 'received');

  putPolicy(ctx.db, { id: 'policy-a', action: 'allow', groupId: 'group-a', version: 3 });
  const rollback = pull(ctx);
  assert.equal(rollback.revision, second.revision + 1);
  assert.notEqual(rollback.deliveryId, first.deliveryId);
  assert.equal(rollback.receipt, null);
  receipt(ctx, rollback, 'received', []);

  ctx.binding.sequence = 3;
  const refreshed = pull(ctx);
  assert.equal(refreshed.deliveryId, rollback.deliveryId);
  assert.equal(refreshed.receipt, 'received');
  assert.equal(readPolicyDeliveryState({
    db: ctx.db,
    organization: ORG,
    record: ctx.binding,
    policies: desiredPolicies({
      db: ctx.db, organizationId: ORG, groupId: ctx.binding.groupId,
    }),
    now: ctx.clock.now,
  }), 'received');

  receipt(ctx, refreshed, 'applied', [
    { id: 'policy-a', version: 3, local: 'allow', effective: 'allow' },
  ]);
  ctx.binding.sequence = 5;
  const newest = pull(ctx);
  assert.equal(newest.deliveryId, rollback.deliveryId);
  assert.equal(newest.receipt, 'applied');
  assert.equal(readPolicyDeliveryState({
    db: ctx.db,
    organization: ORG,
    record: ctx.binding,
    policies: desiredPolicies({
      db: ctx.db, organizationId: ORG, groupId: ctx.binding.groupId,
    }),
    now: ctx.clock.now,
  }), 'applied');
});
