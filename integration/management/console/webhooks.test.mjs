import { test } from 'node:test';
import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { RequestError } from '../server/http.mjs';
import {
  webhooks,
  enqueueWebhook,
  claimWebhook,
  settleWebhook,
} from './webhooks.mjs';

const ENV_KEY = 'RETE_CONSOLE_WEBHOOKS_JSON';
const NOW = 1_800_000_000_000;
const STEP_UP_MS = 5 * 60_000;
const EVENTS = [
  'connection.requested',
  'connection.approved',
  'connection.revoked',
  'policy.publish',
  'policy.rollback',
  'access.set',
  'jobs.start',
  'jobs.cancel',
];
const DEST_A = {
  id: 'primary',
  label: 'Primary',
  url: 'https://hooks.example.test/private-path/token-123',
  secret: 's3cret-value',
};

function withEnv(value, fn) {
  const previous = process.env[ENV_KEY];
  if (value === undefined) delete process.env[ENV_KEY];
  else process.env[ENV_KEY] = typeof value === 'string' ? value : JSON.stringify(value);
  try {
    return fn();
  } finally {
    if (previous === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previous;
  }
}

function makeCtx(db, overrides = {}) {
  const now = overrides.now ?? NOW;
  const actorKey = overrides.actorKey ?? 'actor-1';
  const org = overrides.org ?? 'org-1';
  const calls = { admin: 0, audit: [] };
  const ctx = {
    db,
    config: { organization: { id: org } },
    actorKey,
    now,
    admin: overrides.admin ?? true,
    requireAdmin() {
      calls.admin += 1;
    },
    audit(event, target, summary) {
      calls.audit.push({ event, target, summary });
    },
    stepUp: { verified: true, expiresAt: now + STEP_UP_MS, actorKey, admin: true },
  };
  if (Object.hasOwn(overrides, 'config')) ctx.config = overrides.config;
  if (Object.hasOwn(overrides, 'stepUp')) {
    if (overrides.stepUp === undefined) delete ctx.stepUp;
    else ctx.stepUp = overrides.stepUp;
  }
  if (overrides.omitActor) delete ctx.actorKey;
  return { ctx, calls };
}

function expectRequest(fn, status, code) {
  try {
    fn();
  } catch (error) {
    assert.ok(error instanceof RequestError, 'expected RequestError');
    assert.equal(error.status, status);
    if (code !== undefined) assert.equal(error.code, code);
    return error;
  }
  assert.fail('expected RequestError');
}

function countQueued(db, organization) {
  const row = db.prepare(`
    SELECT COUNT(*) AS count FROM console_webhook_deliveries
    WHERE organization_id = ? AND status = 'queued'
  `).get(organization);
  return Number(row.count);
}

test('unconfigured, malformed and unsupported destinations fail closed', () => {
  withEnv(undefined, () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    assert.deepEqual(webhooks(ctx, 'webhook.list', {}), {
      version: 0,
      destinations: [],
      events: EVENTS,
      endpoints: [],
      deliveries: [],
    });
    assert.equal(calls.admin, 1);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    }), 503, 'unavailable');
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 0,
    }), 503, 'unavailable');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 0, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 503, 'unavailable');
  });

  withEnv('{not-json', () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const list = webhooks(ctx, 'webhook.list', {});
    assert.deepEqual(list.destinations, []);
    assert.deepEqual(list.endpoints, []);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    }), 503, 'unavailable');
  });

  const invalidConfigs = [
    [{ id: 'bad', label: 'Bad', url: 'http://hooks.example.test/private', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://user:pass@hooks.example.test/private', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://@hooks.example.test/private', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https:///hooks.example.test/private', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://hooks.example.test\\private', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://hooks.example.test:99999/private', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://hooks.example.test/private?token=1', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://hooks.example.test/private#frag', secret: 'top-secret' }],
    [{ id: 'bad', label: 'Bad', url: 'https://hooks.example.test/private', secret: 'top-secret', extra: true }],
  ];
  for (const config of invalidConfigs) {
    withEnv(config, () => {
      const db = new DatabaseSync(':memory:');
      const { ctx } = makeCtx(db);
      const list = webhooks(ctx, 'webhook.list', {});
      assert.deepEqual(list.destinations, []);
      assert.deepEqual(list.endpoints, []);
      const text = JSON.stringify(list);
      assert.equal(text.includes('top-secret'), false);
      assert.equal(text.includes('/private'), false);
      assert.equal(text.includes('user:pass'), false);
      expectRequest(() => webhooks(ctx, 'webhook.save', {
        id: 'bad', version: 0, enabled: true, events: ['policy.publish'],
      }), 503, 'unavailable');
    });
  }
});

test('admin gate, strict list payloads and unknown actions', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const noAdmin = makeCtx(db, { admin: false }).ctx;
    expectRequest(() => webhooks(noAdmin, 'webhook.list', {}), 403, 'forbidden');
    const { ctx } = makeCtx(db);
    expectRequest(() => webhooks(ctx, 'webhook.list', { extra: true }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.unknown', {}), 404, 'unknown-action');
    const noOrg = makeCtx(db, { config: { organization: {} } }).ctx;
    expectRequest(() => webhooks(noOrg, 'webhook.list', {}), 400, 'invalid-config');
    const noActor = makeCtx(db, { omitActor: true }).ctx;
    expectRequest(() => webhooks(noActor, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    }), 401, 'unauthenticated');
  });
});

test('save subscribes or replaces with CAS, masks destinations and delete invalidates', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const initial = webhooks(ctx, 'webhook.list', {});
    assert.equal(initial.version, 0);
    assert.deepEqual(initial.destinations, [
      { id: 'primary', label: 'Primary', masked: 'hooks.example.test' },
    ]);
    assert.deepEqual(initial.events, EVENTS);
    assert.equal(JSON.stringify(initial).includes('private-path'), false);
    assert.equal(JSON.stringify(initial).includes('s3cret-value'), false);

    const saved = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['jobs.cancel', 'policy.publish'],
    });
    assert.equal(saved.version, 1);
    assert.deepEqual(saved.endpoints, [{
      id: 'primary',
      label: 'Primary',
      masked: 'hooks.example.test',
      enabled: true,
      events: ['policy.publish', 'jobs.cancel'],
      updatedAt: NOW,
    }]);

    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    }), 409, 'stale-version');
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: true, events: ['not.an.event'],
    }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: true, events: ['policy.publish', 'policy.publish'],
    }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'missing', version: 1, enabled: true, events: ['policy.publish'],
    }), 404, 'not-found');
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: true, events: ['policy.publish'], extra: true,
    }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 0,
    }), 409, 'stale-version');

    const deleted = webhooks(ctx, 'webhook.delete', { id: 'primary', version: 1 });
    assert.equal(deleted.version, 2);
    assert.deepEqual(deleted.endpoints, []);
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 2,
    }), 404, 'not-found');
    const auditText = JSON.stringify(calls.audit.map(item => item.summary));
    assert.equal(auditText.includes('s3cret-value'), false);
    assert.equal(auditText.includes('private-path'), false);
  });
});

test('test action requires confirmation, enabled subscription and fresh admin step-up', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const queued = webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    });
    assert.equal(queued.version, 1);
    assert.equal(queued.receipt.status, 'queued');
    assert.equal(queued.receipt.endpoint, 'primary');
    assert.equal(queued.receipt.event, 'policy.publish');
    assert.equal(queued.receipt.code, null);
    assert.equal(queued.receipt.reason, null);
    assert.equal(queued.receipt.test, true);
    assert.equal(queued.receipt.destinationChanged, false);
    assert.equal(queued.deliveries.length, 1);
    assert.equal(queued.deliveries[0].id, queued.receipt.id);
    assert.equal(queued.deliveries[0].test, true);
    assert.equal(queued.deliveries[0].destinationChanged, false);
    const testAudit = calls.audit.find(item => item.event === 'webhook.test');
    assert.equal(testAudit.target, queued.receipt.id);
    const uuid = queued.receipt.id.replace(/^wh_/, '');
    assert.match(uuid, /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/);
    const claimed = claimWebhook({ db, config, now: NOW + 1 });
    assert.equal(claimed.id, queued.receipt.id);
    assert.equal(JSON.parse(claimed.body).event, 'policy.publish');
    assert.equal(JSON.parse(claimed.body).auditId, `test:${uuid}`);

    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', requestId: randomUUID(),
    }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: false,
      requestId: randomUUID(),
    }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
    }), 400, 'invalid-payload');
    for (const badRequestId of [
      '', 'not-a-uuid', '12345678-1234-1234-7234-123456789abc',
      '01234567-89ab-4def-0123-456789abcdef',
    ]) {
      expectRequest(() => webhooks(ctx, 'webhook.test', {
        id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
        requestId: badRequestId,
      }), 400, 'invalid-payload');
    }
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'unsupported', confirmed: true,
      requestId: randomUUID(),
    }), 400, 'invalid-payload');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(), extra: true,
    }), 400, 'invalid-payload');

    const staleStep = makeCtx(db, {
      now: NOW + 1,
      stepUp: { verified: true, expiresAt: NOW + 1, actorKey: 'actor-1', admin: true },
    }).ctx;
    expectRequest(() => webhooks(staleStep, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const noStep = makeCtx(db, { now: NOW + 1, stepUp: undefined }).ctx;
    expectRequest(() => webhooks(noStep, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const legacyStep = makeCtx(db, {
      now: NOW,
      stepUp: { at: NOW, actorKey: 'actor-1', admin: true },
    }).ctx;
    expectRequest(() => webhooks(legacyStep, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const tooFarStep = makeCtx(db, {
      now: NOW,
      stepUp: {
        verified: true, expiresAt: NOW + STEP_UP_MS + 1, actorKey: 'actor-1', admin: true,
      },
    }).ctx;
    expectRequest(() => webhooks(tooFarStep, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const unverifiedStep = makeCtx(db, {
      now: NOW,
      stepUp: { verified: false, expiresAt: NOW + STEP_UP_MS, actorKey: 'actor-1', admin: true },
    }).ctx;
    expectRequest(() => webhooks(unverifiedStep, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const stringExpiryStep = makeCtx(db, {
      now: NOW,
      stepUp: {
        verified: true, expiresAt: String(NOW + STEP_UP_MS), actorKey: 'actor-1', admin: true,
      },
    }).ctx;
    expectRequest(() => webhooks(stringExpiryStep, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const wrongActor = makeCtx(db, {
      now: NOW + 1,
      stepUp: {
        verified: true, expiresAt: NOW + 1 + STEP_UP_MS, actorKey: 'someone-else', admin: true,
      },
    }).ctx;
    expectRequest(() => webhooks(wrongActor, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 403, 'fresh-mfa-required');
    const { ctx: boundary, calls: boundaryCalls } = makeCtx(db, {
      now: NOW,
      stepUp: { verified: true, expiresAt: NOW + STEP_UP_MS, actorKey: 'actor-1', admin: true },
    });
    const boundaryQueued = webhooks(boundary, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    });
    assert.equal(boundaryQueued.receipt.status, 'queued');
    const originalTestAudits = calls.audit.filter(item => item.event === 'webhook.test');
    assert.equal(originalTestAudits.length, 1);
    assert.equal(originalTestAudits[0].target, queued.receipt.id);
    const boundaryTestAudits = boundaryCalls.audit.filter(
      item => item.event === 'webhook.test',
    );
    assert.equal(boundaryTestAudits.length, 1);
    assert.equal(boundaryTestAudits[0].target, boundaryQueued.receipt.id);

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: false, events: ['policy.publish'],
    });
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 2, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 409, 'not-subscribed');
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 2, enabled: true, events: ['jobs.start'],
    });
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 3, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    }), 409, 'not-subscribed');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      id: 'primary', version: 2, event: 'jobs.start', confirmed: true,
      requestId: randomUUID(),
    }), 409, 'stale-version');
    assert.equal(calls.audit.filter(item => item.event === 'webhook.test').length, 1);
    assert.equal(boundaryCalls.audit.filter(item => item.event === 'webhook.test').length, 1);
  });
});

test('test action deduplicates retries and returns the original receipt including terminal', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const requestId = randomUUID();
    const payload = {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true, requestId,
    };
    const countRows = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries WHERE organization_id = ?
    `).get('org-1').count);
    const first = webhooks(ctx, 'webhook.test', payload);
    assert.equal(first.receipt.status, 'queued');
    assert.equal(countRows(), 1);
    const retried = webhooks(ctx, 'webhook.test', payload);
    assert.equal(retried.receipt.id, first.receipt.id);
    assert.equal(retried.receipt.status, 'queued');
    assert.equal(calls.audit.filter(item => item.event === 'webhook.test').length, 1);
    assert.equal(countRows(), 1);

    const claimed = claimWebhook({ db, config, now: NOW });
    assert.equal(claimed.id, first.receipt.id);
    const sent = settleWebhook({ db, config, now: NOW + 1 }, {
      id: first.receipt.id, code: 204, reason: null,
    });
    assert.equal(sent.status, 'sent');
    const replay = makeCtx(db, { now: NOW + 2 });
    const terminal = webhooks(replay.ctx, 'webhook.test', payload);
    assert.equal(terminal.receipt.id, first.receipt.id);
    assert.equal(terminal.receipt.status, 'sent');
    assert.equal(terminal.receipt.code, 204);
    assert.equal(replay.calls.audit.filter(item => item.event === 'webhook.test').length, 0);
    assert.equal(countRows(), 1);
    assert.equal(claimWebhook({ db, config, now: NOW + 2 }), null);

    const otherActor = makeCtx(db, { now: NOW + 3, actorKey: 'actor-2' });
    const separate = webhooks(otherActor.ctx, 'webhook.test', payload);
    assert.notEqual(separate.receipt.id, first.receipt.id);
    assert.equal(separate.receipt.status, 'queued');
    assert.equal(otherActor.calls.audit.filter(item => item.event === 'webhook.test').length, 1);
    assert.equal(countRows(), 2);
  });

  withEnv([DEST_A], () => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-webhook-replay-'));
    let fileDb = null;
    try {
      const file = join(directory, 'console.sqlite');
      fileDb = new DatabaseSync(file);
      const firstCtx = makeCtx(fileDb, { org: 'org-file' });
      webhooks(firstCtx.ctx, 'webhook.save', {
        id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
      });
      const payload = {
        id: 'primary',
        version: 1,
        event: 'policy.publish',
        confirmed: true,
        requestId: randomUUID(),
      };
      const created = webhooks(firstCtx.ctx, 'webhook.test', payload);
      fileDb.close();
      fileDb = new DatabaseSync(file);
      const reopened = makeCtx(fileDb, { org: 'org-file' });
      const replayed = webhooks(reopened.ctx, 'webhook.test', payload);
      assert.equal(replayed.receipt.id, created.receipt.id);
      assert.equal(replayed.receipt.status, 'queued');
      assert.equal(reopened.calls.audit.filter(item => item.event === 'webhook.test').length, 0);
      const rows = Number(fileDb.prepare(`
        SELECT COUNT(*) AS count FROM console_webhook_deliveries WHERE organization_id = ?
      `).get('org-file').count);
      assert.equal(rows, 1);
    } finally {
      fileDb?.close();
      rmSync(directory, { recursive: true, force: true });
    }
  });
});

test('test action replay binds destination/hash/event/version and fails closed when stale or retired', () => {
  const destB = {
    id: 'secondary',
    label: 'Secondary',
    url: 'https://hooks.example.test/secondary/private-token',
    secret: 'second-secret',
  };
  withEnv([DEST_A, destB], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const countRows = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries WHERE organization_id = ?
    `).get('org-1').count);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true,
      events: ['policy.publish', 'jobs.start'],
    });
    webhooks(ctx, 'webhook.save', {
      id: 'secondary', version: 1, enabled: true, events: ['policy.publish'],
    });
    const requestId = randomUUID();
    const base = {
      id: 'primary', version: 2, event: 'policy.publish', confirmed: true, requestId,
    };
    const first = webhooks(ctx, 'webhook.test', base);
    assert.equal(first.receipt.status, 'queued');
    assert.equal(countRows(), 1);

    expectRequest(() => webhooks(ctx, 'webhook.test', {
      ...base, event: 'jobs.start',
    }), 409, 'request-mismatch');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      ...base, id: 'secondary',
    }), 409, 'request-mismatch');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      ...base, version: 1,
    }), 409, 'stale-version');
    expectRequest(() => webhooks(ctx, 'webhook.test', {
      ...base, extra: true,
    }), 400, 'invalid-payload');
    const noStep = makeCtx(db, { now: NOW, stepUp: undefined }).ctx;
    expectRequest(() => webhooks(noStep, 'webhook.test', base), 403, 'fresh-mfa-required');

    const actorKey = 'actor-1';
    const marker = db.prepare(`
      SELECT dest_hash FROM console_webhook_test_requests
      WHERE organization_id = ? AND actor = ? AND request_id = ?
    `).get('org-1', actorKey, requestId);
    db.prepare(`
      UPDATE console_webhook_test_requests SET dest_hash = ?
      WHERE organization_id = ? AND actor = ? AND request_id = ?
    `).run('deadbeef', 'org-1', actorKey, requestId);
    expectRequest(() => webhooks(ctx, 'webhook.test', base), 409, 'request-mismatch');
    db.prepare(`
      UPDATE console_webhook_test_requests SET dest_hash = ?
      WHERE organization_id = ? AND actor = ? AND request_id = ?
    `).run(marker.dest_hash, 'org-1', actorKey, requestId);
    assert.equal(countRows(), 1);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.test').length, 1);

    const longRetention = 24 * 60 * 60 * 1000;
    const retained = webhooks(makeCtx(db, { now: NOW + longRetention }).ctx, 'webhook.test', base);
    assert.equal(retained.receipt.id, first.receipt.id);
    expectRequest(() => webhooks(
      makeCtx(db, { now: NOW + longRetention + 1 }).ctx, 'webhook.test', base,
    ), 409, 'request-expired');

    const secondId = randomUUID();
    const secondPayload = { ...base, requestId: secondId };
    const second = webhooks(ctx, 'webhook.test', secondPayload);
    assert.equal(second.receipt.status, 'queued');
    assert.equal(countRows(), 2);
    webhooks(makeCtx(db, { now: NOW + longRetention + 2 }).ctx, 'webhook.list', {});
    expectRequest(() => webhooks(
      makeCtx(db, { now: NOW + longRetention + 2 }).ctx, 'webhook.test', secondPayload,
    ), 409, 'request-retired');
    assert.equal(countRows(), 2);

    const thirdId = randomUUID();
    const thirdPayload = { ...base, requestId: thirdId };
    const third = webhooks(ctx, 'webhook.test', thirdPayload);
    db.prepare(`
      DELETE FROM console_webhook_deliveries WHERE organization_id = ? AND delivery_id = ?
    `).run('org-1', third.receipt.id);
    expectRequest(() => webhooks(
      makeCtx(db, { now: NOW + 1 }).ctx, 'webhook.test', thirdPayload,
    ), 409, 'request-retired');
    assert.equal(countRows(), 2);
  });
});

test('enqueue, claim and settle handle success, sanitized failure and expired claims', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish', 'connection.requested'],
    });

    assert.equal(enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'audit-1',
    }).length, 1);
    assert.deepEqual(enqueueWebhook({
      db, config, now: NOW, event: 'connection.approved', auditId: 'audit-x',
    }), []);
    assert.deepEqual(enqueueWebhook({
      db, config, now: NOW, event: 'not.allowed', auditId: 'audit-x',
    }), []);
    let list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.deliveries.length, 1);
    assert.equal(list.deliveries[0].status, 'queued');
    assert.equal(list.deliveries[0].test, false);
    assert.equal(list.deliveries[0].destinationChanged, false);

    const first = claimWebhook({ db, config, now: NOW });
    assert.ok(first);
    assert.equal(first.url, DEST_A.url);
    assert.equal(first.secret, DEST_A.secret);
    const body = JSON.parse(first.body);
    assert.equal(body.event, 'policy.publish');
    assert.equal(body.auditId, 'audit-1');
    assert.equal(body.at, NOW);
    assert.equal(first.body.includes('private-path'), false);
    assert.equal(first.body.includes('s3cret-value'), false);
    assert.equal(claimWebhook({ db, config, now: NOW }), null);

    const settleAudit = [];
    const settle = (now, receipt) => settleWebhook(
      { db, config, now, audit: (...args) => settleAudit.push(args) },
      receipt,
    );
    const sent = settle(NOW + 1, { id: first.id, code: 204, reason: null });
    assert.equal(sent.status, 'sent');
    assert.equal(sent.code, 204);
    assert.equal(sent.reason, null);
    assert.equal(settle(NOW + 2, { id: first.id, code: 500, reason: 'late' }).status, 'sent');
    assert.equal(settleAudit.length, 1);
    assert.equal(settleAudit[0][0], 'webhook.sent');
    assert.equal(JSON.stringify(settleAudit).includes('s3cret-value'), false);
    list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.deliveries[0].status, 'sent');

    enqueueWebhook({ db, config, now: NOW + 3, event: 'policy.publish', auditId: 'audit-2' });
    const second = claimWebhook({ db, config, now: NOW + 3 });
    const httpFailed = settle(NOW + 4, {
      id: second.id,
      code: 500,
      reason: 'https://hooks.example.test/private-path s3cret-value',
    });
    assert.equal(httpFailed.status, 'failed');
    assert.equal(httpFailed.code, 500);
    assert.equal(httpFailed.reason, 'http-error');

    enqueueWebhook({ db, config, now: NOW + 5, event: 'policy.publish', auditId: 'audit-3' });
    const third = claimWebhook({ db, config, now: NOW + 5 });
    const transportFailed = settle(NOW + 6, {
      id: third.id,
      code: null,
      reason: 's3cret-value https://hooks.example.test/private-path',
    });
    assert.equal(transportFailed.status, 'failed');
    assert.equal(transportFailed.code, null);
    assert.equal(transportFailed.reason, 'transport-error');

    enqueueWebhook({ db, config, now: NOW + 7, event: 'policy.publish', auditId: 'audit-4' });
    const fourth = claimWebhook({ db, config, now: NOW + 7 });
    const redirected = settle(NOW + 8, { id: fourth.id, code: 302, reason: null });
    assert.equal(redirected.status, 'failed');
    assert.equal(redirected.code, 302);
    assert.equal(redirected.reason, 'redirect');

    enqueueWebhook({ db, config, now: NOW + 9, event: 'policy.publish', auditId: 'audit-5' });
    const fifth = claimWebhook({ db, config, now: NOW + 10 });
    assert.equal(claimWebhook({ db, config, now: NOW + 120_000 }), null);
    const expired = settle(NOW + 120_000, { id: fifth.id, code: 200, reason: null });
    assert.equal(expired.status, 'failed');
    assert.equal(expired.code, null);
    assert.equal(expired.reason, 'claim-expired');

    list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.deliveries.length, 5);
    assert.equal(list.deliveries.some(item => item.status === 'queued'), false);
    const text = JSON.stringify(list);
    assert.equal(text.includes('private-path'), false);
    assert.equal(text.includes('s3cret-value'), false);
    assert.equal(settleAudit.filter(args => args[0] === 'webhook.failed').length, 3);
  });
});

test('queued sends are tenant scoped and invalidated by disable, delete and destination changes', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const org2 = makeCtx(db, { org: 'org-2' }).ctx;
    const config1 = { organization: { id: 'org-1' } };
    const config2 = { organization: { id: 'org-2' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    webhooks(org2, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    enqueueWebhook({ db, config: config1, now: NOW, event: 'policy.publish', auditId: 'a1' });
    assert.equal(claimWebhook({ db, config: config2, now: NOW }), null);
    assert.equal(webhooks(org2, 'webhook.list', {}).deliveries.length, 0);

    const disabled = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: false, events: ['policy.publish'],
    });
    assert.equal(disabled.version, 2);
    const disabledDelivery = disabled.deliveries.find(item => item.at === NOW);
    assert.equal(disabledDelivery.status, 'failed');
    assert.equal(disabledDelivery.reason, 'endpoint-disabled');
    assert.equal(claimWebhook({ db, config: config1, now: NOW }), null);

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 2, enabled: true, events: ['policy.publish'],
    });
    enqueueWebhook({ db, config: config1, now: NOW + 1, event: 'policy.publish', auditId: 'a2' });
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 2,
    }), 409, 'stale-version');
    const deleted = webhooks(ctx, 'webhook.delete', { id: 'primary', version: 3 });
    assert.equal(deleted.version, 4);
    assert.equal(deleted.endpoints.length, 0);
    assert.ok(deleted.deliveries.some(item => item.status === 'failed' &&
      item.reason === 'endpoint-deleted'));
    assert.equal(claimWebhook({ db, config: config1, now: NOW + 1 }), null);

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 4, enabled: true, events: ['policy.publish'],
    });
    enqueueWebhook({ db, config: config1, now: NOW + 2, event: 'policy.publish', auditId: 'a3' });
    process.env[ENV_KEY] = JSON.stringify([{
      ...DEST_A,
      url: 'https://hooks.example.test/new-private-path',
      secret: 'new-secret',
    }]);
    const changedList = webhooks(ctx, 'webhook.list', {});
    assert.equal(changedList.version, 6);
    assert.equal(changedList.endpoints.length, 1);
    assert.equal(changedList.endpoints[0].enabled, false);
    assert.equal(changedList.endpoints[0].reason, 'destination-changed');
    assert.equal(changedList.endpoints[0].requiresSave, true);
    const changedNow = changedList.deliveries.find(item => item.at === NOW + 2);
    assert.equal(changedNow.status, 'failed');
    assert.equal(changedNow.reason, 'destination-changed');
    assert.equal(changedNow.test, false);
    assert.equal(changedNow.destinationChanged, true);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.failed' &&
      item.summary.includes(`delivery=${changedNow.id}`)).length, 1);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 5, enabled: true, events: ['policy.publish'],
    }), 409, 'stale-version');
    assert.deepEqual(enqueueWebhook({
      db, config: config1, now: NOW + 2, event: 'policy.publish', auditId: 'a-stale',
    }), []);
    const claimAudits = [];
    assert.equal(claimWebhook({
      db,
      config: config1,
      now: NOW + 2,
      audit: (...args) => claimAudits.push(args),
    }), null);
    const list = webhooks(ctx, 'webhook.list', {});
    const changed = list.deliveries.find(item => item.at === NOW + 2);
    assert.equal(changed.status, 'failed');
    assert.equal(changed.reason, 'destination-changed');
    assert.equal(changed.test, false);
    assert.equal(changed.destinationChanged, true);
    assert.equal(claimAudits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${changed.id}`)).length, 0);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.failed' &&
      item.summary.includes(`delivery=${changed.id}`)).length, 1);
    const auditText = JSON.stringify(calls.audit.map(item => item.summary));
    assert.equal(auditText.includes('new-private-path'), false);
    assert.equal(auditText.includes('new-secret'), false);
    const text = JSON.stringify(list);
    assert.equal(text.includes('new-private-path'), false);
    assert.equal(text.includes('new-secret'), false);

    const resaved = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 6, enabled: true, events: ['policy.publish'],
    });
    assert.equal(resaved.version, 7);
    assert.equal(resaved.endpoints[0].enabled, true);
    assert.equal(resaved.endpoints[0].requiresSave, undefined);
    const fresh = enqueueWebhook({
      db, config: config1, now: NOW + 3, event: 'policy.publish', auditId: 'a4',
    });
    assert.equal(fresh.length, 1);
    const freshClaim = claimWebhook({ db, config: config1, now: NOW + 3 });
    assert.equal(freshClaim.url, 'https://hooks.example.test/new-private-path');
    assert.equal(freshClaim.secret, 'new-secret');
    const freshView = webhooks(ctx, 'webhook.list', {}).deliveries.find(
      item => item.id === fresh[0].id,
    );
    assert.equal(freshView.test, false);
    assert.equal(freshView.destinationChanged, false);

    const org2List = webhooks(org2, 'webhook.list', {});
    assert.equal(org2List.version, 2);
    assert.equal(org2List.endpoints[0].enabled, false);
    assert.equal(org2List.endpoints[0].requiresSave, true);
    assert.equal(org2List.deliveries.length, 0);
  });
});

test('outbox backpressure and list cap are bounded', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    const audit = [];
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    for (let index = 0; index < 205; index += 1) {
      enqueueWebhook({
        db,
        config,
        now: NOW + index,
        event: 'policy.publish',
        auditId: `audit-${index}`,
        audit: (...args) => audit.push(args),
      });
    }
    assert.equal(countQueued(db, 'org-1'), 200);
    const fullCount = Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries
      WHERE organization_id = ? AND status = 'failed' AND reason = 'queue-full'
    `).get('org-1').count);
    assert.equal(fullCount, 5);
    assert.equal(audit.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes('reason=queue-full')).length, 5);
    assert.equal(new Set(audit.map(args => args[2])).size, 5);
    const list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.deliveries.length, 50);
    assert.equal(list.deliveries[0].at, NOW + 204);
    assert.equal(list.deliveries[0].status, 'failed');
    assert.equal(list.deliveries[0].reason, 'queue-full');
    assert.equal(list.deliveries[4].at, NOW + 200);
    assert.equal(list.deliveries[4].reason, 'queue-full');
    assert.equal(list.deliveries[5].at, NOW + 199);
    assert.equal(list.deliveries[5].status, 'queued');
    assert.equal(list.deliveries[49].at, NOW + 155);
  });
});

test('outbox saturation records queue-full terminal receipts and audits for every omitted destination', () => {
  const destB = {
    id: 'secondary',
    label: 'Secondary',
    url: 'https://hooks.example.test/secondary/private-token',
    secret: 'second-secret',
  };
  const destC = {
    id: 'tertiary',
    label: 'Tertiary',
    url: 'https://hooks.example.test/tertiary/private-token',
    secret: 'third-secret',
  };
  withEnv([DEST_A, destB, destC], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    webhooks(ctx, 'webhook.save', {
      id: 'secondary', version: 1, enabled: true, events: ['policy.publish'],
    });
    webhooks(ctx, 'webhook.save', {
      id: 'tertiary', version: 2, enabled: true, events: ['policy.publish'],
    });
    for (let index = 0; index < 66; index += 1) {
      const seeded = enqueueWebhook({
        db,
        config,
        now: NOW + index,
        event: 'policy.publish',
        auditId: `seed-${index}`,
      });
      assert.equal(seeded.length, 3);
    }
    assert.equal(countQueued(db, 'org-1'), 198);

    const partialAudit = [];
    const partial = enqueueWebhook({
      db,
      config,
      now: NOW + 1000,
      event: 'policy.publish',
      auditId: 'audit-partial',
      audit: (...args) => partialAudit.push(args),
    });
    assert.equal(partial.length, 3);
    assert.equal(partial[0].endpoint, 'primary');
    assert.equal(partial[0].status, 'queued');
    assert.equal(partial[1].endpoint, 'secondary');
    assert.equal(partial[1].status, 'queued');
    assert.equal(partial[2].endpoint, 'tertiary');
    assert.equal(partial[2].status, 'failed');
    assert.equal(partial[2].reason, 'queue-full');
    assert.equal(partial[2].code, null);
    assert.equal(countQueued(db, 'org-1'), 200);
    assert.equal(partialAudit.length, 1);
    assert.equal(partialAudit[0][0], 'webhook.failed');
    assert.equal(partialAudit[0][1], 'tertiary');
    assert.equal(partialAudit[0][2], `delivery=${partial[2].id} endpoint=tertiary ` +
      'event=policy.publish status=failed code=none reason=queue-full');
    for (const id of [partial[0].id, partial[1].id]) {
      const stored = db.prepare(`
        SELECT status FROM console_webhook_deliveries
        WHERE organization_id = ? AND delivery_id = ?
      `).get('org-1', id);
      assert.equal(stored.status, 'queued');
    }

    const fullAudit = [];
    const full = enqueueWebhook({
      db,
      config,
      now: NOW + 1001,
      event: 'policy.publish',
      auditId: 'audit-full',
      audit: (...args) => fullAudit.push(args),
    });
    assert.equal(full.length, 3);
    assert.deepEqual(full.map(item => item.endpoint), ['primary', 'secondary', 'tertiary']);
    assert.ok(full.every(item => item.status === 'failed' && item.reason === 'queue-full'));
    assert.equal(countQueued(db, 'org-1'), 200);
    assert.equal(fullAudit.length, 3);
    assert.equal(new Set(fullAudit.map(args => args[2])).size, 3);
    for (const item of full) {
      assert.equal(fullAudit.filter(args => args[0] === 'webhook.failed' &&
        args[1] === item.endpoint && args[2].includes(`delivery=${item.id}`)).length, 1);
    }
    const failed = db.prepare(`
      SELECT delivery_id, status, reason, settled_at FROM console_webhook_deliveries
      WHERE organization_id = ? AND status = 'failed'
    `).all('org-1');
    assert.equal(failed.length, 4);
    assert.ok(failed.every(row => row.reason === 'queue-full' &&
      Number.isSafeInteger(row.settled_at)));
    const auditText = JSON.stringify([...partialAudit, ...fullAudit]);
    assert.equal(auditText.includes('private-token'), false);
    assert.equal(auditText.includes('second-secret'), false);
    assert.equal(auditText.includes('third-secret'), false);
    assert.equal(auditText.includes('s3cret-value'), false);
  });
});

test('only 2xx with null transport reason settles as sent', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });

    const first = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'a1',
    })[0];
    const claimedFirst = claimWebhook({ db, config, now: NOW });
    assert.equal(claimedFirst.id, first.id);
    const failedAudit = [];
    const failed = settleWebhook({
      db,
      config,
      now: NOW + 1,
      audit: (...args) => failedAudit.push(args),
    }, { id: first.id, code: 200, reason: 'timeout' });
    assert.equal(failed.status, 'failed');
    assert.equal(failed.code, 200);
    assert.equal(failed.reason, 'timeout');
    assert.equal(failedAudit.length, 1);
    assert.equal(failedAudit[0][0], 'webhook.failed');

    const second = enqueueWebhook({
      db, config, now: NOW + 2, event: 'policy.publish', auditId: 'a2',
    })[0];
    const claimedSecond = claimWebhook({ db, config, now: NOW + 2 });
    assert.equal(claimedSecond.id, second.id);
    const sentAudit = [];
    const sent = settleWebhook({
      db,
      config,
      now: NOW + 3,
      audit: (...args) => sentAudit.push(args),
    }, { id: second.id, code: 204, reason: null });
    assert.equal(sent.status, 'sent');
    assert.equal(sent.code, 204);
    assert.equal(sent.reason, null);
    assert.equal(sentAudit.length, 1);
    assert.equal(sentAudit[0][0], 'webhook.sent');
  });
});

test('missing config bumps CAS, disables stale endpoints and claim settles without config', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const first = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'a1',
    })[0];
    const claimed = claimWebhook({ db, config, now: NOW });
    assert.equal(claimed.id, first.id);
    const queued = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'a2',
    })[0];

    delete process.env[ENV_KEY];
    const audits = [];
    assert.equal(claimWebhook({
      db,
      config,
      now: NOW + 1,
      audit: (...args) => audits.push(args),
    }), null);
    const list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.version, 2);
    assert.equal(list.endpoints.length, 1);
    assert.equal(list.endpoints[0].enabled, false);
    assert.equal(list.endpoints[0].reason, 'destination-changed');
    assert.equal(list.endpoints[0].requiresSave, true);
    const failed = list.deliveries.filter(item => item.status === 'failed' &&
      item.reason === 'destination-changed');
    assert.equal(failed.length, 2);
    assert.ok(failed.every(item => item.test === false && item.destinationChanged === true));
    for (const id of [first.id, queued.id]) {
      assert.equal(audits.filter(args => args[0] === 'webhook.failed' &&
        args[2].includes(`delivery=${id}`)).length, 1);
    }

    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 1,
    }), 409, 'stale-version');
    const deleted = webhooks(ctx, 'webhook.delete', { id: 'primary', version: 2 });
    assert.equal(deleted.version, 3);
    assert.deepEqual(deleted.endpoints, []);
    assert.ok(calls.audit.some(item => item.event === 'webhook.delete'));
  });
});

test('cold startup with stored endpoints and missing config bumps version', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    db.prepare('DELETE FROM console_webhook_destination_state').run();
    delete process.env[ENV_KEY];
    const list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.version, 2);
    assert.equal(list.endpoints.length, 1);
    assert.equal(list.endpoints[0].requiresSave, true);
    assert.equal(list.endpoints[0].enabled, false);
  });
});

test('old queued item never replays after observed config removal', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const old = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'old',
    })[0];
    delete process.env[ENV_KEY];
    const audits = [];
    assert.equal(claimWebhook({
      db,
      config,
      now: NOW,
      audit: (...args) => audits.push(args),
    }), null);
    assert.equal(audits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${old.id}`)).length, 1);

    process.env[ENV_KEY] = JSON.stringify([DEST_A]);
    const restored = webhooks(ctx, 'webhook.list', {});
    assert.equal(restored.version, 3);
    assert.equal(restored.endpoints[0].enabled, true);
    assert.equal(restored.endpoints[0].requiresSave, undefined);
    const fresh = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'new',
    });
    assert.equal(fresh.length, 1);
    const claimed = claimWebhook({ db, config, now: NOW + 1 });
    assert.equal(claimed.id, fresh[0].id);
    assert.notEqual(claimed.id, old.id);
    const list = webhooks(ctx, 'webhook.list', {});
    const oldView = list.deliveries.find(item => item.id === old.id);
    assert.equal(oldView.status, 'failed');
    assert.equal(oldView.reason, 'destination-changed');
  });
});

test('direct settle observes destination removal and invalidates old queued deliveries', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    const audits = [];
    const audit = (...args) => audits.push(args);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const first = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'first',
    })[0];
    const second = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'second',
    })[0];
    const claimed = claimWebhook({ db, config, now: NOW });
    assert.equal(claimed.id, first.id);

    delete process.env[ENV_KEY];
    expectRequest(() => settleWebhook(
      { db, config, now: NOW + 1, audit },
      { id: first.id, code: 204 },
    ), 400, 'invalid-payload');
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 1);
    assert.equal(countQueued(db, 'org-1'), 1);
    assert.equal(db.prepare(`
      SELECT status FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', first.id).status, 'delivering');
    assert.equal(audits.length, 0);

    const settled = settleWebhook(
      { db, config, now: NOW + 2, audit },
      { id: first.id, code: 204, reason: null },
    );
    assert.equal(settled.id, first.id);
    assert.equal(settled.status, 'sent');
    assert.equal(settled.code, 204);
    assert.equal(settled.reason, null);
    assert.equal(audits.filter(args => args[0] === 'webhook.sent' &&
      args[2].includes(`delivery=${first.id}`)).length, 1);
    assert.equal(audits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${second.id}`)).length, 1);
    const secondRow = db.prepare(`
      SELECT status, reason FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', second.id);
    assert.equal(secondRow.status, 'failed');
    assert.equal(secondRow.reason, 'destination-changed');
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 2);

    process.env[ENV_KEY] = JSON.stringify([DEST_A]);
    assert.equal(claimWebhook({ db, config, now: NOW + 2, audit }), null);
    const restored = webhooks(ctx, 'webhook.list', {});
    assert.equal(restored.version, 3);
    const secondView = restored.deliveries.find(item => item.id === second.id);
    assert.equal(secondView.status, 'failed');
    assert.equal(secondView.reason, 'destination-changed');
    assert.equal(audits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${second.id}`)).length, 1);
    assert.equal(audits.filter(args => args[0] === 'webhook.sent' &&
      args[2].includes(`delivery=${first.id}`)).length, 1);
  });
});

test('direct settle with unchanged configuration preserves queued work and revision', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    const audits = [];
    const audit = (...args) => audits.push(args);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const first = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'first',
    })[0];
    const second = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'second',
    })[0];
    const claimed = claimWebhook({ db, config, now: NOW });
    assert.equal(claimed.id, first.id);

    const settled = settleWebhook(
      { db, config, now: NOW + 2, audit },
      { id: first.id, code: 204, reason: null },
    );
    assert.equal(settled.status, 'sent');
    assert.equal(settled.code, 204);
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 1);
    assert.equal(countQueued(db, 'org-1'), 1);
    assert.equal(audits.filter(args => args[0] === 'webhook.failed').length, 0);
    assert.equal(audits.filter(args => args[0] === 'webhook.sent' &&
      args[2].includes(`delivery=${first.id}`)).length, 1);
    const claimedSecond = claimWebhook({ db, config, now: NOW + 2, audit });
    assert.equal(claimedSecond.id, second.id);
  });
});

test('direct settle fails closed when queued invalidation is swallowed and recovers', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    const audits = [];
    const audit = (...args) => audits.push(args);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const first = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'first',
    })[0];
    const second = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'second',
    })[0];
    const claimed = claimWebhook({ db, config, now: NOW });
    assert.equal(claimed.id, first.id);
    const oldFingerprint = db.prepare(`
      SELECT fingerprint FROM console_webhook_destination_state WHERE organization_id = ?
    `).get('org-1').fingerprint;

    delete process.env[ENV_KEY];
    db.exec(`
      CREATE TRIGGER swallow_queued_fail_settle BEFORE UPDATE ON console_webhook_deliveries
      WHEN OLD.organization_id = 'org-1' AND OLD.status = 'queued' AND NEW.status = 'failed'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => settleWebhook(
      { db, config, now: NOW + 2, audit },
      { id: first.id, code: 204, reason: null },
    ), 503, 'unavailable');
    const firstRow = db.prepare(`
      SELECT status, code, reason, settled_at FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', first.id);
    assert.equal(firstRow.status, 'delivering');
    assert.equal(firstRow.code, null);
    assert.equal(firstRow.reason, null);
    assert.equal(firstRow.settled_at, null);
    assert.equal(db.prepare(`
      SELECT status FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', second.id).status, 'queued');
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 1);
    assert.equal(db.prepare(`
      SELECT fingerprint FROM console_webhook_destination_state WHERE organization_id = ?
    `).get('org-1').fingerprint, oldFingerprint);
    assert.equal(audits.length, 0);
    db.exec('DROP TRIGGER swallow_queued_fail_settle');

    const retried = settleWebhook(
      { db, config, now: NOW + 2, audit },
      { id: first.id, code: 204, reason: null },
    );
    assert.equal(retried.status, 'sent');
    assert.equal(retried.code, 204);
    const secondRow = db.prepare(`
      SELECT status, reason FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', second.id);
    assert.equal(secondRow.status, 'failed');
    assert.equal(secondRow.reason, 'destination-changed');
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 2);
    assert.equal(audits.filter(args => args[0] === 'webhook.sent' &&
      args[2].includes(`delivery=${first.id}`)).length, 1);
    assert.equal(audits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${second.id}`)).length, 1);
  });
});

test('list fails queued rows on changed or removed destinations and revert cannot resurrect them', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    const failedFor = id => calls.audit.filter(item => item.event === 'webhook.failed' &&
      item.summary.includes(`delivery=${id}`));
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const changed = {
      ...DEST_A,
      url: 'https://hooks.example.test/changed-private-path',
      secret: 'changed-secret',
    };
    const oldOne = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'old-one',
    })[0];
    process.env[ENV_KEY] = JSON.stringify([changed]);
    const changedList = webhooks(ctx, 'webhook.list', {});
    assert.equal(changedList.version, 2);
    assert.equal(changedList.endpoints[0].enabled, false);
    assert.equal(changedList.endpoints[0].reason, 'destination-changed');
    assert.equal(changedList.endpoints[0].requiresSave, true);
    const oldOneView = changedList.deliveries.find(item => item.id === oldOne.id);
    assert.equal(oldOneView.status, 'failed');
    assert.equal(oldOneView.reason, 'destination-changed');
    assert.equal(oldOneView.destinationChanged, true);
    assert.equal(failedFor(oldOne.id).length, 1);
    assert.equal(claimWebhook({ db, config, now: NOW }), null);

    process.env[ENV_KEY] = JSON.stringify([DEST_A]);
    const reverted = webhooks(ctx, 'webhook.list', {});
    assert.equal(reverted.version, 3);
    assert.equal(reverted.endpoints[0].enabled, true);
    assert.equal(reverted.endpoints[0].requiresSave, undefined);
    const stillFailed = reverted.deliveries.find(item => item.id === oldOne.id);
    assert.equal(stillFailed.status, 'failed');
    assert.equal(stillFailed.reason, 'destination-changed');
    assert.equal(failedFor(oldOne.id).length, 1);
    assert.equal(claimWebhook({ db, config, now: NOW }), null);
    const revertedAudit = JSON.stringify(calls.audit.map(item => item.summary));
    assert.equal(revertedAudit.includes('changed-private-path'), false);
    assert.equal(revertedAudit.includes('changed-secret'), false);

    const fresh = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'fresh',
    })[0];
    const claimedFresh = claimWebhook({ db, config, now: NOW + 1 });
    assert.equal(claimedFresh.id, fresh.id);
    settleWebhook({ db, config, now: NOW + 2 }, {
      id: fresh.id, code: 204, reason: null,
    });

    const oldTwo = enqueueWebhook({
      db, config, now: NOW + 3, event: 'policy.publish', auditId: 'old-two',
    })[0];
    delete process.env[ENV_KEY];
    const removedList = webhooks(ctx, 'webhook.list', {});
    assert.equal(removedList.version, 4);
    assert.equal(removedList.endpoints[0].enabled, false);
    assert.equal(removedList.endpoints[0].reason, 'destination-changed');
    const oldTwoView = removedList.deliveries.find(item => item.id === oldTwo.id);
    assert.equal(oldTwoView.status, 'failed');
    assert.equal(oldTwoView.reason, 'destination-changed');
    assert.equal(failedFor(oldTwo.id).length, 1);
    assert.equal(claimWebhook({ db, config, now: NOW + 3 }), null);

    process.env[ENV_KEY] = JSON.stringify([DEST_A]);
    const restored = webhooks(ctx, 'webhook.list', {});
    assert.equal(restored.version, 5);
    assert.equal(restored.endpoints[0].enabled, true);
    const oldTwoRestored = restored.deliveries.find(item => item.id === oldTwo.id);
    assert.equal(oldTwoRestored.status, 'failed');
    assert.equal(oldTwoRestored.reason, 'destination-changed');
    assert.equal(failedFor(oldTwo.id).length, 1);
    assert.equal(claimWebhook({ db, config, now: NOW + 3 }), null);
  });
});

test('mutations check CAS before reporting a missing destination or endpoint', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'missing', version: 0, enabled: true, events: ['policy.publish'],
    }), 409, 'stale-version');
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'missing', version: 1, enabled: true, events: ['policy.publish'],
    }), 404, 'not-found');
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'missing', version: 0,
    }), 409, 'stale-version');
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'missing', version: 1,
    }), 404, 'not-found');
    process.env[ENV_KEY] = JSON.stringify([{ ...DEST_A, url: 'https://hooks.example.test/new' }]);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'missing', version: 1, enabled: true, events: ['policy.publish'],
    }), 409, 'stale-version');
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'missing', version: 1,
    }), 409, 'stale-version');
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 1,
    }), 409, 'stale-version');
    const list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.version, 2);
    assert.equal(list.endpoints.length, 1);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'missing', version: 2, enabled: true, events: ['policy.publish'],
    }), 404, 'not-found');
  });
});

test('invalidation, lease expiry and claim error emit one audit per failed transition', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary',
      version: 0,
      enabled: true,
      events: ['policy.publish', 'connection.requested'],
    });
    const unsub = enqueueWebhook({
      db, config, now: NOW, event: 'connection.requested', auditId: 'u',
    })[0];
    const disabled = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'd',
    })[0];
    const failedFor = id => calls.audit.filter(item => item.event === 'webhook.failed' &&
      item.summary.includes(`delivery=${id}`));

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: true, events: ['policy.publish'],
    });
    assert.equal(failedFor(unsub.id).length, 1);
    assert.ok(failedFor(unsub.id)[0].summary.includes('reason=unsubscribed'));
    assert.equal(failedFor(disabled.id).length, 0);

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 2, enabled: false, events: ['policy.publish'],
    });
    assert.equal(failedFor(disabled.id).length, 1);
    assert.ok(failedFor(disabled.id)[0].summary.includes('reason=endpoint-disabled'));

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 3, enabled: true, events: ['policy.publish'],
    });
    const deleted = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'del',
    })[0];
    webhooks(ctx, 'webhook.delete', { id: 'primary', version: 4 });
    assert.equal(failedFor(deleted.id).length, 1);
    assert.ok(failedFor(deleted.id)[0].summary.includes('reason=endpoint-deleted'));

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 5, enabled: true, events: ['policy.publish'],
    });
    const lease = enqueueWebhook({
      db, config, now: NOW + 2, event: 'policy.publish', auditId: 'lease',
    })[0];
    const claimed = claimWebhook({ db, config, now: NOW + 2 });
    assert.equal(claimed.id, lease.id);
    const leaseAudits = [];
    assert.equal(claimWebhook({
      db,
      config,
      now: NOW + 2 + 60_000,
      audit: (...args) => leaseAudits.push(args),
    }), null);
    assert.equal(leaseAudits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${lease.id}`)).length, 1);
    assert.ok(leaseAudits.find(args => args[2].includes(`delivery=${lease.id}`))[2]
      .includes('reason=claim-expired'));
    const settleAudits = [];
    const expired = settleWebhook({
      db,
      config,
      now: NOW + 2 + 60_001,
      audit: (...args) => settleAudits.push(args),
    }, { id: lease.id, code: 200, reason: null });
    assert.equal(expired.status, 'failed');
    assert.equal(expired.reason, 'claim-expired');
    assert.equal(settleAudits.length, 0);

    const broken = enqueueWebhook({
      db, config, now: NOW + 100, event: 'policy.publish', auditId: 'err',
    })[0];
    db.prepare(`
      UPDATE console_webhook_endpoints SET events_json = ?
      WHERE organization_id = ? AND destination_id = ?
    `).run('{bad-json', 'org-1', 'primary');
    const errorAudits = [];
    assert.equal(claimWebhook({
      db,
      config,
      now: NOW + 100,
      audit: (...args) => errorAudits.push(args),
    }), null);
    assert.equal(errorAudits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${broken.id}`)).length, 1);
    const brokenRow = db.prepare(`
      SELECT status, reason FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', broken.id);
    assert.equal(brokenRow.status, 'failed');
    assert.equal(brokenRow.reason, 'claim-error');
  });
});

test('test markers survive at capacity, retirement blocks replays and expiry scopes per org', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config1 = { organization: { id: 'org-1' } };
    const ctx1 = now => makeCtx(db, { now }).ctx;
    const ctx2 = now => makeCtx(db, { org: 'org-2', now }).ctx;
    const retention = 24 * 60 * 60 * 1000;
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    webhooks(ctx2(NOW + 5_000), 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const destHash = db.prepare(`
      SELECT dest_hash FROM console_webhook_endpoints
      WHERE organization_id = ? AND destination_id = ?
    `).get('org-1', 'primary').dest_hash;
    const markerCount = organization => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_test_requests
      WHERE organization_id = ?
    `).get(organization).count);
    const org1Deliveries = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries
      WHERE organization_id = ?
    `).get('org-1').count);

    const oldRequestId = randomUUID();
    const oldPayload = {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: oldRequestId,
    };
    const oldCreated = webhooks(ctx1(NOW), 'webhook.test', oldPayload);
    assert.equal(oldCreated.receipt.status, 'queued');
    const oldClaimed = claimWebhook({ db, config: config1, now: NOW });
    assert.equal(oldClaimed.id, oldCreated.receipt.id);
    const oldSettled = settleWebhook({ db, config: config1, now: NOW + 1 }, {
      id: oldCreated.receipt.id, code: 204, reason: null,
    });
    assert.equal(oldSettled.status, 'sent');

    const insertMarker = db.prepare(`
      INSERT INTO console_webhook_test_requests
        (organization_id, actor, request_id, endpoint_id, dest_hash, event, version,
         delivery_id, created_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    `);
    for (let index = 0; index < 1000; index += 1) {
      insertMarker.run('org-1', 'actor-1', randomUUID(), 'primary', destHash,
        'policy.publish', 1, `wh_seed_${index}`, NOW + 1 + index);
    }
    const insertCompleted = db.prepare(`
      INSERT INTO console_webhook_deliveries
        (organization_id, delivery_id, endpoint_id, event, status, at, code, reason,
         audit_id, dest_hash, claimed_at, claim_expires_at, settled_at)
      VALUES ('org-1', ?, 'primary', 'policy.publish', 'sent', ?, 204, NULL,
              NULL, ?, NULL, NULL, ?)
    `);
    for (let index = 0; index < 205; index += 1) {
      insertCompleted.run(`wh_hist_${index}`, NOW + 2 + index, destHash, NOW + 2 + index);
    }
    assert.equal(markerCount('org-1'), 1001);

    const org2RequestId = randomUUID();
    const org2Payload = {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: org2RequestId,
    };
    const org2Created = webhooks(ctx2(NOW + 5_000), 'webhook.test', org2Payload);
    assert.equal(org2Created.receipt.status, 'queued');
    assert.equal(markerCount('org-2'), 1);

    webhooks(ctx1(NOW + 20_000), 'webhook.list', {});
    assert.equal(markerCount('org-1'), 1001);
    assert.equal(markerCount('org-2'), 1);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', oldCreated.receipt.id).count), 0);
    const retiredReplay = makeCtx(db, { now: NOW + 20_001 });
    expectRequest(
      () => webhooks(retiredReplay.ctx, 'webhook.test', oldPayload),
      409,
      'request-retired',
    );
    assert.equal(retiredReplay.calls.audit.filter(item => item.event === 'webhook.test').length, 0);

    const boundary = NOW + retention;
    webhooks(ctx1(boundary), 'webhook.list', {});
    assert.equal(markerCount('org-1'), 1001);
    const boundaryReplay = makeCtx(db, { now: boundary });
    expectRequest(
      () => webhooks(boundaryReplay.ctx, 'webhook.test', oldPayload),
      409,
      'request-retired',
    );

    const insertQueued = db.prepare(`
      INSERT INTO console_webhook_deliveries
        (organization_id, delivery_id, endpoint_id, event, status, at, code, reason,
         audit_id, dest_hash, claimed_at, claim_expires_at, settled_at)
      VALUES ('org-1', ?, 'primary', 'policy.publish', 'queued', ?, NULL, NULL,
              NULL, ?, NULL, NULL, NULL)
    `);
    for (let index = 0; index < 199; index += 1) {
      insertQueued.run(`wh_cap_${index}`, boundary, destHash);
    }
    const liveRequestId = randomUUID();
    const livePayload = {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: liveRequestId,
    };
    const liveCtx = makeCtx(db, { now: boundary });
    const liveCreated = webhooks(liveCtx.ctx, 'webhook.test', livePayload);
    assert.equal(liveCreated.receipt.status, 'queued');
    assert.equal(countQueued(db, 'org-1'), 200);
    const deliveriesAtCap = org1Deliveries();
    const markersAtCap = markerCount('org-1');
    assert.equal(markersAtCap, 1002);

    const liveReplay = makeCtx(db, { now: boundary });
    const replayedLive = webhooks(liveReplay.ctx, 'webhook.test', livePayload);
    assert.equal(replayedLive.receipt.id, liveCreated.receipt.id);
    assert.equal(liveReplay.calls.audit.filter(item => item.event === 'webhook.test').length, 0);

    expectRequest(() => webhooks(ctx1(boundary), 'webhook.test', oldPayload),
      409, 'request-retired');
    expectRequest(() => webhooks(ctx1(boundary), 'webhook.test', {
      ...oldPayload, event: 'jobs.start',
    }), 409, 'request-mismatch');
    const unsubscribed = makeCtx(db, { now: boundary });
    expectRequest(() => webhooks(unsubscribed.ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'jobs.start', confirmed: true,
      requestId: randomUUID(),
    }), 409, 'not-subscribed');

    const newCtx = makeCtx(db, { now: boundary });
    const newRequestId = randomUUID();
    expectRequest(() => webhooks(newCtx.ctx, 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: newRequestId,
    }), 409, 'queue-full');
    assert.equal(newCtx.calls.audit.length, 0);
    assert.equal(countQueued(db, 'org-1'), 200);
    assert.equal(org1Deliveries(), deliveriesAtCap);
    assert.equal(markerCount('org-1'), markersAtCap);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_test_requests
      WHERE organization_id = ? AND request_id = ?
    `).get('org-1', newRequestId).count), 0);

    const org2Replay = makeCtx(db, { org: 'org-2', now: boundary });
    const replayedOrg2 = webhooks(org2Replay.ctx, 'webhook.test', org2Payload);
    assert.equal(replayedOrg2.receipt.id, org2Created.receipt.id);
    assert.equal(org2Replay.calls.audit.filter(item => item.event === 'webhook.test').length, 0);
    const org2New = webhooks(ctx2(boundary), 'webhook.test', {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    });
    assert.equal(org2New.receipt.status, 'queued');
    assert.equal(markerCount('org-2'), 2);
    assert.equal(markerCount('org-1'), markersAtCap);

    const expiry = boundary + 2_000;
    expectRequest(() => webhooks(ctx1(expiry), 'webhook.test', oldPayload),
      409, 'request-expired');
    webhooks(ctx1(expiry), 'webhook.list', {});
    assert.equal(markerCount('org-1'), 1);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_test_requests
      WHERE organization_id = ? AND request_id = ?
    `).get('org-1', oldRequestId).count), 0);
    assert.equal(markerCount('org-2'), 2);
    const org2Still = makeCtx(db, { org: 'org-2', now: expiry });
    const org2After = webhooks(org2Still.ctx, 'webhook.test', org2Payload);
    assert.equal(org2After.receipt.id, org2Created.receipt.id);
    assert.equal(org2Still.calls.audit.filter(item => item.event === 'webhook.test').length, 0);

    db.prepare(`
      DELETE FROM console_webhook_deliveries WHERE organization_id = ? AND status = 'queued'
    `).run('org-1');
    assert.equal(countQueued(db, 'org-1'), 0);
    const reuseCtx = makeCtx(db, { now: expiry });
    const reused = webhooks(reuseCtx.ctx, 'webhook.test', oldPayload);
    assert.notEqual(reused.receipt.id, oldCreated.receipt.id);
    assert.equal(reused.receipt.status, 'queued');
    assert.equal(reuseCtx.calls.audit.filter(item => item.event === 'webhook.test').length, 1);
    assert.equal(markerCount('org-1'), 2);
    assert.equal(markerCount('org-2'), 2);
  });
});

test('swallowed mandatory endpoint and state writes fail closed without advancing version or audit', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    webhooks(ctx, 'webhook.list', {});
    db.exec(`
      CREATE TRIGGER swallow_state_insert BEFORE INSERT ON console_webhook_state
      WHEN NEW.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    }), 503, 'unavailable');
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').count), 0);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_endpoints WHERE organization_id = ?
    `).get('org-1').count), 0);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.save').length, 0);
    db.exec('DROP TRIGGER swallow_state_insert');

    const saved = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    assert.equal(saved.version, 1);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.save').length, 1);

    db.exec(`
      CREATE TRIGGER swallow_endpoint_update BEFORE UPDATE ON console_webhook_endpoints
      WHEN OLD.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: false, events: ['jobs.start'],
    }), 503, 'unavailable');
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 1);
    const unchanged = db.prepare(`
      SELECT enabled, events_json FROM console_webhook_endpoints
      WHERE organization_id = ? AND destination_id = ?
    `).get('org-1', 'primary');
    assert.equal(Number(unchanged.enabled), 1);
    assert.equal(unchanged.events_json, JSON.stringify(['policy.publish']));
    assert.equal(calls.audit.filter(item => item.event === 'webhook.save').length, 1);
    db.exec('DROP TRIGGER swallow_endpoint_update');

    const updated = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: false, events: ['jobs.start'],
    });
    assert.equal(updated.version, 2);
    assert.equal(updated.endpoints[0].enabled, false);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.save').length, 2);

    db.exec(`
      CREATE TRIGGER swallow_endpoint_delete BEFORE DELETE ON console_webhook_endpoints
      WHEN OLD.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 2,
    }), 503, 'unavailable');
    assert.equal(Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version), 2);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_endpoints WHERE organization_id = ?
    `).get('org-1').count), 1);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.delete').length, 0);
    db.exec('DROP TRIGGER swallow_endpoint_delete');

    const deleted = webhooks(ctx, 'webhook.delete', { id: 'primary', version: 2 });
    assert.equal(deleted.version, 3);
    assert.deepEqual(deleted.endpoints, []);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.delete').length, 1);
  });

  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    webhooks(ctx, 'webhook.list', {});
    db.exec(`
      CREATE TRIGGER swallow_endpoint_insert BEFORE INSERT ON console_webhook_endpoints
      WHEN NEW.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    }), 503, 'unavailable');
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').count), 0);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_endpoints WHERE organization_id = ?
    `).get('org-1').count), 0);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.save').length, 0);
    db.exec('DROP TRIGGER swallow_endpoint_insert');

    const saved = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    assert.equal(saved.version, 1);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.save').length, 1);
  });
});

test('webhook.test marker failure leaves no orphan delivery or audit and retries cleanly', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    db.exec(`
      CREATE TRIGGER swallow_marker_insert BEFORE INSERT ON console_webhook_test_requests
      WHEN NEW.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    const payload = {
      id: 'primary', version: 1, event: 'policy.publish', confirmed: true,
      requestId: randomUUID(),
    };
    expectRequest(() => webhooks(ctx, 'webhook.test', payload), 503, 'unavailable');
    const count = table => Number(db.prepare(
      `SELECT COUNT(*) AS count FROM ${table} WHERE organization_id = ?`,
    ).get('org-1').count);
    assert.equal(count('console_webhook_deliveries'), 0);
    assert.equal(count('console_webhook_test_requests'), 0);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.test').length, 0);
    db.exec('DROP TRIGGER swallow_marker_insert');

    const queued = webhooks(ctx, 'webhook.test', payload);
    assert.equal(queued.receipt.status, 'queued');
    assert.equal(count('console_webhook_deliveries'), 1);
    assert.equal(count('console_webhook_test_requests'), 1);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.test').length, 1);
  });
});

test('settle requires an applied terminal transition and retries after swallowed updates', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const audits = [];
    const audit = (...args) => audits.push(args);
    const swallow = `
      CREATE TRIGGER swallow_settle BEFORE UPDATE ON console_webhook_deliveries
      WHEN OLD.status = 'delivering' AND NEW.status IN ('sent', 'failed')
      BEGIN SELECT RAISE(IGNORE); END;
    `;
    const first = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'a1',
    })[0];
    const claimed = claimWebhook({ db, config, now: NOW });
    assert.equal(claimed.id, first.id);
    db.exec(swallow);
    expectRequest(() => settleWebhook(
      { db, config, now: NOW + 1, audit }, { id: claimed.id, code: 204, reason: null },
    ), 503, 'unavailable');
    assert.equal(db.prepare(`
      SELECT status FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', claimed.id).status, 'delivering');
    assert.equal(audits.length, 0);
    db.exec('DROP TRIGGER swallow_settle');

    const sent = settleWebhook(
      { db, config, now: NOW + 2, audit }, { id: claimed.id, code: 204, reason: null },
    );
    assert.equal(sent.status, 'sent');
    assert.equal(sent.code, 204);
    assert.equal(audits.length, 1);
    assert.equal(audits[0][0], 'webhook.sent');

    db.exec(swallow);
    const idempotent = settleWebhook(
      { db, config, now: NOW + 3, audit }, { id: claimed.id, code: 500, reason: 'late' },
    );
    assert.equal(idempotent.status, 'sent');
    assert.equal(idempotent.reason, null);
    assert.equal(audits.length, 1);
    db.exec('DROP TRIGGER swallow_settle');

    const second = enqueueWebhook({
      db, config, now: NOW + 10, event: 'policy.publish', auditId: 'a2',
    })[0];
    const expiredClaim = claimWebhook({ db, config, now: NOW + 10 });
    assert.equal(expiredClaim.id, second.id);
    const expiredAt = NOW + 10 + 60_000;
    db.exec(swallow);
    expectRequest(() => settleWebhook(
      { db, config, now: expiredAt, audit },
      { id: expiredClaim.id, code: 200, reason: null },
    ), 503, 'unavailable');
    assert.equal(db.prepare(`
      SELECT status FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', expiredClaim.id).status, 'delivering');
    assert.equal(audits.length, 1);
    db.exec('DROP TRIGGER swallow_settle');

    const expired = settleWebhook(
      { db, config, now: expiredAt + 1, audit },
      { id: expiredClaim.id, code: 200, reason: null },
    );
    assert.equal(expired.status, 'failed');
    assert.equal(expired.code, null);
    assert.equal(expired.reason, 'claim-expired');
    assert.equal(audits.length, 2);
    assert.equal(audits[1][0], 'webhook.failed');
  });
});

test('completed delivery history is pruned to 200 per organization on every path', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    for (let index = 0; index < 205; index += 1) {
      const at = NOW + index * 3;
      const created = enqueueWebhook({
        db, config, now: at, event: 'policy.publish', auditId: `audit-${index}`,
      });
      assert.equal(created.length, 1);
      const claimed = claimWebhook({ db, config, now: at });
      assert.ok(claimed);
      const settled = settleWebhook({ db, config, now: at + 1 }, {
        id: claimed.id,
        code: 200,
        reason: null,
      });
      assert.equal(settled.status, 'sent');
    }
    const countCompleted = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries
      WHERE organization_id = ? AND status IN ('sent', 'failed')
    `).get('org-1').count);
    assert.equal(countCompleted(), 200);

    const insert = db.prepare(`
      INSERT INTO console_webhook_deliveries
        (organization_id, delivery_id, endpoint_id, event, status, at, code, reason,
         audit_id, dest_hash, claimed_at, claim_expires_at, settled_at)
      VALUES ('org-1', ?, 'primary', 'policy.publish', 'failed', ?, NULL,
              'claim-expired', NULL, 'hash', NULL, NULL, ?)
    `);
    for (let index = 0; index < 5; index += 1) {
      insert.run(`wh_extra_${index}`, NOW + 10_000 + index, NOW + 10_000 + index);
    }
    assert.equal(countCompleted(), 205);
    const list = webhooks(ctx, 'webhook.list', {});
    assert.equal(list.deliveries.length, 50);
    assert.equal(countCompleted(), 200);
  });
});

test('swallowed queued invalidation rolls back save/delete and recovers', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true,
      events: ['policy.publish', 'connection.requested'],
    });
    const queued = enqueueWebhook({
      db, config, now: NOW, event: 'connection.requested', auditId: 'u1',
    })[0];
    assert.equal(queued.status, 'queued');
    const versionOf = () => Number(db.prepare(`
      SELECT version FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').version);
    const deliveryOf = id => db.prepare(`
      SELECT status, reason FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', id);
    const endpointRow = () => db.prepare(`
      SELECT enabled, events_json FROM console_webhook_endpoints
      WHERE organization_id = ? AND destination_id = ?
    `).get('org-1', 'primary');
    const failureAudits = id => calls.audit.filter(item => item.event === 'webhook.failed' &&
      item.summary.includes(`delivery=${id}`));
    const saveAudits = () => calls.audit.filter(item => item.event === 'webhook.save');
    const deleteAudits = () => calls.audit.filter(item => item.event === 'webhook.delete');
    const initialEvents = endpointRow().events_json;

    db.exec(`
      CREATE TRIGGER swallow_queued_fail BEFORE UPDATE ON console_webhook_deliveries
      WHEN OLD.organization_id = 'org-1' AND OLD.status = 'queued' AND NEW.status = 'failed'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: true, events: ['policy.publish'],
    }), 503, 'unavailable');
    assert.equal(versionOf(), 1);
    assert.equal(endpointRow().events_json, initialEvents);
    assert.equal(deliveryOf(queued.id).status, 'queued');
    assert.equal(failureAudits(queued.id).length, 0);
    assert.equal(saveAudits().length, 1);

    expectRequest(() => webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: false, events: ['policy.publish'],
    }), 503, 'unavailable');
    assert.equal(versionOf(), 1);
    assert.equal(Number(endpointRow().enabled), 1);
    assert.equal(deliveryOf(queued.id).status, 'queued');
    assert.equal(saveAudits().length, 1);
    db.exec('DROP TRIGGER swallow_queued_fail');

    const disabled = webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 1, enabled: false, events: ['policy.publish'],
    });
    assert.equal(disabled.version, 2);
    assert.equal(Number(endpointRow().enabled), 0);
    const disabledView = disabled.deliveries.find(item => item.id === queued.id);
    assert.equal(disabledView.status, 'failed');
    assert.equal(disabledView.reason, 'endpoint-disabled');
    assert.equal(failureAudits(queued.id).length, 1);

    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 2, enabled: true, events: ['policy.publish'],
    });
    const toDelete = enqueueWebhook({
      db, config, now: NOW + 1, event: 'policy.publish', auditId: 'd1',
    })[0];
    db.exec(`
      CREATE TRIGGER swallow_queued_fail_delete BEFORE UPDATE ON console_webhook_deliveries
      WHEN OLD.organization_id = 'org-1' AND OLD.status = 'queued' AND NEW.status = 'failed'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.delete', {
      id: 'primary', version: 3,
    }), 503, 'unavailable');
    assert.equal(versionOf(), 3);
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_endpoints
      WHERE organization_id = ? AND destination_id = ?
    `).get('org-1', 'primary').count), 1);
    assert.equal(deliveryOf(toDelete.id).status, 'queued');
    assert.equal(deleteAudits().length, 0);
    db.exec('DROP TRIGGER swallow_queued_fail_delete');

    const deleted = webhooks(ctx, 'webhook.delete', { id: 'primary', version: 3 });
    assert.equal(deleted.version, 4);
    assert.equal(failureAudits(toDelete.id).length, 1);
    assert.ok(failureAudits(toDelete.id)[0].summary.includes('reason=endpoint-deleted'));
    assert.equal(deleteAudits().length, 1);
  });
});

test('swallowed destination fingerprint writes roll back version and recover', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    const fingerprintCount = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_destination_state WHERE organization_id = ?
    `).get('org-1').count);
    const versionRows = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_state WHERE organization_id = ?
    `).get('org-1').count);
    const versionOf = () => {
      const row = db.prepare(`
        SELECT version FROM console_webhook_state WHERE organization_id = ?
      `).get('org-1');
      return row === undefined ? 0 : Number(row.version);
    };
    const seeded = webhooks(ctx, 'webhook.list', {});
    assert.equal(seeded.version, 0);
    assert.equal(fingerprintCount(), 1);
    db.prepare(`
      DELETE FROM console_webhook_destination_state WHERE organization_id = ?
    `).run('org-1');
    assert.equal(fingerprintCount(), 0);
    assert.equal(versionOf(), 0);
    assert.equal(versionRows(), 0);
    db.exec(`
      CREATE TRIGGER swallow_fingerprint_insert BEFORE INSERT ON console_webhook_destination_state
      WHEN NEW.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => webhooks(ctx, 'webhook.list', {}), 503, 'unavailable');
    assert.equal(fingerprintCount(), 0);
    assert.equal(versionOf(), 0);
    assert.equal(versionRows(), 0);
    assert.equal(calls.audit.length, 0);
    db.exec('DROP TRIGGER swallow_fingerprint_insert');

    const initial = webhooks(ctx, 'webhook.list', {});
    assert.equal(initial.version, 0);
    assert.equal(fingerprintCount(), 1);
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    const queued = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'q1',
    })[0];
    const oldFingerprint = db.prepare(`
      SELECT fingerprint FROM console_webhook_destination_state WHERE organization_id = ?
    `).get('org-1').fingerprint;
    process.env[ENV_KEY] = JSON.stringify([{
      ...DEST_A, url: 'https://hooks.example.test/changed-fingerprint',
    }]);
    db.exec(`
      CREATE TRIGGER swallow_fingerprint_update BEFORE UPDATE ON console_webhook_destination_state
      WHEN OLD.organization_id = 'org-1'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    const failureAudits = id => calls.audit.filter(item => item.event === 'webhook.failed' &&
      item.summary.includes(`delivery=${id}`));
    expectRequest(() => webhooks(ctx, 'webhook.list', {}), 503, 'unavailable');
    assert.equal(versionOf(), 1);
    assert.equal(db.prepare(`
      SELECT fingerprint FROM console_webhook_destination_state WHERE organization_id = ?
    `).get('org-1').fingerprint, oldFingerprint);
    assert.equal(db.prepare(`
      SELECT status FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', queued.id).status, 'queued');
    assert.equal(failureAudits(queued.id).length, 0);
    db.exec('DROP TRIGGER swallow_fingerprint_update');

    const recovered = webhooks(ctx, 'webhook.list', {});
    assert.equal(recovered.version, 2);
    assert.equal(recovered.endpoints[0].enabled, false);
    assert.equal(recovered.endpoints[0].reason, 'destination-changed');
    assert.equal(Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ? AND status = 'failed'
        AND reason = 'destination-changed'
    `).get('org-1', queued.id).count), 1);
    assert.equal(failureAudits(queued.id).length, 1);
  });
});

test('swallowed claim expiry rolls back and recovers without duplicate audit', () => {
  withEnv([DEST_A], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx, calls } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    enqueueWebhook({ db, config, now: NOW, event: 'policy.publish', auditId: 'c1' });
    const claimed = claimWebhook({ db, config, now: NOW });
    assert.ok(claimed);
    const deliveryOf = () => db.prepare(`
      SELECT status, reason FROM console_webhook_deliveries
      WHERE organization_id = ? AND delivery_id = ?
    `).get('org-1', claimed.id);
    const audits = [];
    const audit = (...args) => audits.push(args);
    db.exec(`
      CREATE TRIGGER swallow_claim_expiry BEFORE UPDATE ON console_webhook_deliveries
      WHEN OLD.organization_id = 'org-1' AND OLD.status = 'delivering' AND NEW.status = 'failed'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => claimWebhook({
      db, config, now: NOW + 60_000, audit,
    }), 503, 'unavailable');
    assert.equal(deliveryOf().status, 'delivering');
    assert.equal(deliveryOf().reason, null);
    assert.equal(audits.filter(args => args[0] === 'webhook.failed').length, 0);
    db.exec('DROP TRIGGER swallow_claim_expiry');

    assert.equal(claimWebhook({ db, config, now: NOW + 60_000, audit }), null);
    assert.equal(deliveryOf().status, 'failed');
    assert.equal(deliveryOf().reason, 'claim-expired');
    assert.equal(audits.filter(args => args[0] === 'webhook.failed' &&
      args[2].includes(`delivery=${claimed.id}`) &&
      args[2].includes('reason=claim-expired')).length, 1);
    assert.equal(calls.audit.filter(item => item.event === 'webhook.failed').length, 0);
  });
});

test('direct enqueue rolls back partial deliveries on swallowed insert and recovers', () => {
  const destB = {
    id: 'secondary',
    label: 'Secondary',
    url: 'https://hooks.example.test/secondary/private-token',
    secret: 'second-secret',
  };
  withEnv([DEST_A, destB], () => {
    const db = new DatabaseSync(':memory:');
    const { ctx } = makeCtx(db);
    const config = { organization: { id: 'org-1' } };
    webhooks(ctx, 'webhook.save', {
      id: 'primary', version: 0, enabled: true, events: ['policy.publish'],
    });
    webhooks(ctx, 'webhook.save', {
      id: 'secondary', version: 1, enabled: true, events: ['policy.publish'],
    });
    const deliveryCount = () => Number(db.prepare(`
      SELECT COUNT(*) AS count FROM console_webhook_deliveries WHERE organization_id = ?
    `).get('org-1').count);
    db.exec(`
      CREATE TRIGGER swallow_second_insert BEFORE INSERT ON console_webhook_deliveries
      WHEN NEW.organization_id = 'org-1' AND NEW.endpoint_id = 'secondary'
      BEGIN SELECT RAISE(IGNORE); END;
    `);
    expectRequest(() => enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'e1',
    }), 503, 'unavailable');
    assert.equal(deliveryCount(), 0);
    db.exec('DROP TRIGGER swallow_second_insert');
    const created = enqueueWebhook({
      db, config, now: NOW, event: 'policy.publish', auditId: 'e1',
    });
    assert.equal(created.length, 2);
    assert.deepEqual(created.map(item => item.endpoint), ['primary', 'secondary']);
    assert.equal(deliveryCount(), 2);
  });
});
