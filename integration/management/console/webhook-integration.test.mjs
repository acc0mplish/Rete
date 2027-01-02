import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { openConsoleGateway, CONSOLE_PATH } from './gateway.mjs';
import { dispatch as defaultDispatch } from './dispatch.mjs';
import { claimWebhook, enqueueWebhook } from './webhooks.mjs';
import { startWebhookDelivery } from './webhook-delivery.mjs';
import { rejectRequest, RequestError } from '../server/http.mjs';

const ENV_KEY = 'RETE_CONSOLE_WEBHOOKS_JSON';
const ORIGIN = 'https://console.localhost:9443';
const SESSION_REVISION = '0123456789abcdef'.repeat(2);
const SCOPE_REVISION = 'a'.repeat(64);
const DEST = Object.freeze({
  id: 'primary',
  label: 'Primary',
  url: 'https://hooks.example.test/private-path/token-123',
  secret: 's3cret-value',
});
const ADMIN_MEMBER = Object.freeze({
  id: 'member-admin',
  issuer: 'https://issuer.example',
  subject: 'admin-subject',
  role: 'admin',
  sites: ['site-1'],
});
const VIEWER_MEMBER = Object.freeze({
  id: 'member-viewer',
  issuer: 'https://issuer.example',
  subject: 'viewer-subject',
  role: 'viewer',
  sites: ['site-1'],
});
const WEBHOOK_SYSTEM_ACTOR = createHash('sha256')
  .update('console-system:webhook-delivery:v1')
  .digest('hex');
const RECONCILE_ACTOR = createHash('sha256')
  .update('console-system:session-reconcile:v1')
  .digest('hex');

function makeSession(member, admin) {
  return {
    organization: { id: 'org-1', label: 'Org' },
    principal: { id: member.id, label: member.id, role: member.role },
    permissions: { clients: true, organization: admin },
    scopeRevision: SCOPE_REVISION,
    scope: { sites: [], groups: [], os: [] },
    syncedAt: 0,
  };
}

function configureWebhooks(t, destinations = [DEST]) {
  const previous = process.env[ENV_KEY];
  process.env[ENV_KEY] = typeof destinations === 'string'
    ? destinations
    : JSON.stringify(destinations);
  t.after(() => {
    if (previous === undefined) delete process.env[ENV_KEY];
    else process.env[ENV_KEY] = previous;
  });
}

function createFixture(t, {
  member = ADMIN_MEMBER,
  session,
  auth,
  registry,
  dispatch = defaultDispatch,
} = {}) {
  const directory = mkdtempSync(join(tmpdir(), 'rete-webhook-integration-'));
  const config = {
    db: join(directory, 'management.sqlite'),
    origin: ORIGIN,
    organization: { id: 'org-1', label: 'Org' },
  };
  const state = {
    member,
    session: session ?? makeSession(member, member.role === 'admin'),
    sessionRevision: SESSION_REVISION,
  };
  const effectiveAuth = auth ?? {
    member: () => state.member,
    sessionRevision: () => state.sessionRevision,
  };
  const accessCalls = [];
  const effectiveRegistry = registry ?? {
    me: () => state.session,
    consoleAccess: (calledMember, action, payload, now) => {
      accessCalls.push({ calledMember, action, payload, now });
      return { ok: true, action };
    },
  };
  const gateway = openConsoleGateway({
    auth: effectiveAuth,
    registry: effectiveRegistry,
    config,
    dispatch,
  });
  t.after(() => {
    try {
      gateway.close();
    } finally {
      rmSync(directory, { recursive: true, force: true });
    }
  });
  return {
    directory,
    config,
    state,
    auth: effectiveAuth,
    registry: effectiveRegistry,
    accessCalls,
    gateway,
  };
}

function makeRequest({
  method = 'POST',
  url = CONSOLE_PATH,
  headers = {},
  body = { action: 'webhook.list', payload: {} },
} = {}) {
  const values = {
    origin: ORIGIN,
    'content-type': 'application/json',
    'x-rete-scope-revision': SCOPE_REVISION,
    'x-rete-session-revision': SESSION_REVISION,
  };
  for (const [name, value] of Object.entries(headers)) {
    const key = name.toLowerCase();
    if (value === undefined) delete values[key];
    else values[key] = value;
  }
  const payload = body === undefined ? '' : typeof body === 'string' ? body : JSON.stringify(body);
  const req = Readable.from(payload.length === 0 ? [] : [Buffer.from(payload)]);
  req.method = method;
  req.url = url;
  req.headers = {};
  req.headersDistinct = {};
  for (const [name, value] of Object.entries(values)) {
    const list = Array.isArray(value) ? value : [value];
    req.headers[name] = list.join(', ');
    req.headersDistinct[name] = list;
  }
  req.socket = { encrypted: true };
  return req;
}

function makeResponse() {
  return {
    status: null,
    body: null,
    headers: {},
    headersSent: false,
    destroyed: false,
    writableEnded: false,
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, responseHeaders = {}) {
      this.status = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(responseHeaders)) {
        this.headers[name.toLowerCase()] = value;
      }
    },
    end(payload) {
      this.writableEnded = true;
      if (payload !== undefined) this.body = JSON.parse(payload);
    },
  };
}

async function send(gateway, req) {
  const res = makeResponse();
  try {
    await gateway.route(req, res);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    rejectRequest(res, error.status, error.code);
  }
  return { status: res.status, body: res.body };
}

async function subscribe(gateway, events) {
  const response = await send(gateway, makeRequest({
    body: {
      action: 'webhook.save',
      payload: { id: DEST.id, version: 0, enabled: true, events },
    },
  }));
  assert.equal(response.status, 200);
  return response;
}

function auditRows(gateway) {
  return gateway.withDatabase(db => db.prepare(`
    SELECT id, org, actor, at, event, target, summary
    FROM console_audit ORDER BY id
  `).all().map(row => ({ ...row })));
}

function deliveryRows(gateway) {
  return gateway.withDatabase(db => db.prepare(`
    SELECT organization_id, delivery_id, endpoint_id, event, status, at, audit_id,
           reason, settled_at
    FROM console_webhook_deliveries ORDER BY rowid
  `).all().map(row => ({ ...row })));
}

async function waitFor(predicate, timeoutMs = 1500) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await new Promise(resolve => setTimeout(resolve, 5));
  }
}

test('webhook domain is routed only for admins through the console gateway', async t => {
  configureWebhooks(t);
  const admin = createFixture(t);
  const listed = await send(admin.gateway, makeRequest());
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.body.data.destinations, [{
    id: 'primary', label: 'Primary', masked: 'hooks.example.test',
  }]);
  assert.equal(listed.body.data.events.includes('policy.publish'), true);

  const viewer = createFixture(t, {
    member: VIEWER_MEMBER,
    session: makeSession(VIEWER_MEMBER, true),
  });
  const denied = await send(viewer.gateway, makeRequest());
  assert.equal(denied.status, 403);
  assert.deepEqual(denied.body, { code: 'forbidden' });
  assert.equal(auditRows(viewer.gateway).some(row => row.event === 'console.denied'), true);

  let requireAdminCalls = 0;
  assert.throws(
    () => defaultDispatch({
      admin: false,
      requireAdmin() { requireAdminCalls += 1; },
    }, 'webhook.list', {}),
    error => error instanceof RequestError && error.status === 403 && error.code === 'forbidden',
  );
  assert.equal(requireAdminCalls, 1);
  assert.throws(
    () => defaultDispatch({ admin: true }, 'webhook.list', {}),
    error => error instanceof RequestError && error.status === 503,
  );
});

test('rolling back the enclosing transaction leaves no webhook delivery behind', async t => {
  configureWebhooks(t);
  let insideDeliveries = 0;
  const dispatch = (ctx, action, payload) => {
    if (action.startsWith('webhook.')) return defaultDispatch(ctx, action, payload);
    ctx.audit('policy.publish', 'target-secret', 'published');
    insideDeliveries = Number(ctx.db.prepare(
      'SELECT COUNT(*) AS count FROM console_webhook_deliveries',
    ).get().count);
    throw new RequestError(409, 'deliberate-conflict');
  };
  const fixture = createFixture(t, { dispatch });
  await subscribe(fixture.gateway, ['policy.publish']);
  const response = await send(fixture.gateway, makeRequest({
    body: { action: 'test.rollback', payload: {} },
  }));
  assert.equal(response.status, 409);
  assert.deepEqual(response.body, { code: 'deliberate-conflict' });
  assert.equal(insideDeliveries, 1);
  assert.deepEqual(deliveryRows(fixture.gateway), []);
  assert.equal(auditRows(fixture.gateway).some(row => row.event === 'policy.publish'), false);
});

test('real audited events queue with exact rowid audit ids and no payload or target leak', async t => {
  configureWebhooks(t);
  let capturedNow = null;
  const dispatch = (ctx, action, payload) => {
    if (action.startsWith('webhook.')) return defaultDispatch(ctx, action, payload);
    if (action === 'test.publish') {
      capturedNow = ctx.now;
      ctx.audit('policy.publish', 'target-secret', 'published');
      ctx.audit('connection.revoked', 'device-target', 'revoked');
      return { acknowledged: true };
    }
    return defaultDispatch(ctx, action, payload);
  };
  const fixture = createFixture(t, { dispatch });
  await subscribe(fixture.gateway, ['policy.publish', 'connection.revoked', 'access.set']);
  const response = await send(fixture.gateway, makeRequest({
    body: {
      action: 'test.publish',
      payload: { secret: 'payload-secret', target: 'payload-target' },
    },
  }));
  assert.equal(response.status, 200);
  assert.deepEqual(response.body.data, { acknowledged: true });

  const audits = auditRows(fixture.gateway).filter(
    row => row.event === 'policy.publish' || row.event === 'connection.revoked',
  );
  assert.equal(audits.length, 2);
  const deliveries = deliveryRows(fixture.gateway);
  assert.equal(deliveries.length, 2);
  for (const audit of audits) {
    assert.equal(audit.org, 'org-1');
    assert.equal(audit.at, capturedNow);
    const delivery = deliveries.find(row => row.event === audit.event);
    assert.ok(delivery);
    assert.equal(delivery.organization_id, 'org-1');
    assert.equal(delivery.status, 'queued');
    assert.equal(delivery.at, audit.at);
    assert.equal(delivery.audit_id, String(audit.id));
  }

  const claimed = await fixture.gateway.withDatabase(db => claimWebhook({
    db,
    config: fixture.config,
    now: capturedNow,
  }));
  assert.ok(claimed);
  const body = JSON.parse(claimed.body);
  assert.deepEqual(Object.keys(body).sort(), ['at', 'auditId', 'event', 'id']);
  const policyAudit = audits.find(row => row.event === 'policy.publish');
  assert.equal(body.event, 'policy.publish');
  assert.equal(body.auditId, String(policyAudit.id));
  assert.equal(body.at, capturedNow);
  const serialized = JSON.stringify(body);
  for (const value of [
    'payload-secret', 'payload-target', 'target-secret', 'device-target',
    ADMIN_MEMBER.id, ADMIN_MEMBER.issuer, ADMIN_MEMBER.subject,
    DEST.url, DEST.secret, 'private-path', 's3cret-value',
  ]) {
    assert.equal(serialized.includes(value), false, value);
  }
});

test('trusted device audit and session reconciliation queue connection.revoked with their rowids', async t => {
  configureWebhooks(t);
  const activeRevision = '1'.repeat(32);
  const inactiveRevision = '2'.repeat(32);
  const activeHash = createHash('sha256').update(activeRevision, 'utf8').digest('hex');
  const inactiveHash = createHash('sha256').update(inactiveRevision, 'utf8').digest('hex');
  let bound = null;
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    isConsoleSessionActive: hash => hash === activeHash,
    bindConsoleSessionInvalidation(callback) {
      bound = callback;
      let released = false;
      return () => {
        if (released) return;
        released = true;
        if (bound === callback) bound = null;
      };
    },
  };
  const fixture = createFixture(t, { auth });
  await subscribe(fixture.gateway, ['connection.revoked']);

  const fingerprint = 'b'.repeat(64);
  let trustedNow = null;
  const trustedAuditId = fixture.gateway.runTransaction(({ db, now }) => {
    trustedNow = now;
    db.exec('CREATE TABLE webhook_probe (value TEXT NOT NULL)');
    const audit = fixture.gateway.trustedAudit(db, fixture.config, fingerprint, now);
    audit('connection.consent.allowed', 'device-not-emitted', 'not allowlisted');
    audit('connection.revoked', 'device-trusted', 'request conn_1 revoked (suspended)');
    return db.prepare(
      "SELECT id FROM console_audit WHERE event = 'connection.revoked'",
    ).get().id;
  });
  const audits = auditRows(fixture.gateway);
  const deliveries = deliveryRows(fixture.gateway);
  assert.equal(audits.filter(row => row.event === 'connection.revoked').length, 1);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].event, 'connection.revoked');
  assert.equal(deliveries[0].audit_id, String(trustedAuditId));
  assert.equal(deliveries[0].at, trustedNow);
  const trustedAudit = audits.find(row => row.id === trustedAuditId);
  assert.notEqual(trustedAudit.actor, fingerprint);

  const prepared = await send(fixture.gateway, makeRequest({
    body: { action: 'connection.list', payload: {} },
  }));
  assert.equal(prepared.status, 200);
  fixture.gateway.runTransaction(({ db, now }) => {
    db.prepare(`
      INSERT INTO console_connection_request
        (organization_id, request_id, device_id, binding, generation, mode, client,
         operator_key, session_revision_hash, state, consent_state, approval_state,
         issued_at, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'conn_stale', 'device-1', 'binding-1', 1, 'desktop', 'app',
      'operator-key', inactiveHash, 'pending', 'none', 'pending', 0, 9_999_999_999_999, now,
    );
    return {};
  });
  fixture.gateway.close();

  const reopened = openConsoleGateway({
    auth,
    registry: fixture.registry,
    config: fixture.config,
    dispatch: defaultDispatch,
  });
  try {
    const allAudits = reopened.withDatabase(db => db.prepare(`
      SELECT id, org, actor, at, event, target, summary
      FROM console_audit ORDER BY id
    `).all().map(row => ({ ...row })));
    const reconciled = allAudits.filter(
      row => row.event === 'connection.revoked' && row.target === 'device-1',
    );
    assert.equal(reconciled.length, 1);
    assert.equal(reconciled[0].actor, RECONCILE_ACTOR);
    assert.equal(reconciled[0].summary, 'request conn_stale revoked (session-invalid)');
    const allDeliveries = reopened.withDatabase(db => db.prepare(`
      SELECT event, audit_id, at FROM console_webhook_deliveries ORDER BY rowid
    `).all().map(row => ({ ...row })));
    assert.equal(allDeliveries.length, 2);
    const reconciledDelivery = allDeliveries.find(row => row.audit_id === String(reconciled[0].id));
    assert.ok(reconciledDelivery);
    assert.equal(reconciledDelivery.event, 'connection.revoked');
    assert.equal(reconciledDelivery.at, reconciled[0].at);
  } finally {
    reopened.close();
  }
  assert.equal(bound, null);
});

test('access.set is emitted only after the registry write succeeds', async t => {
  configureWebhooks(t);
  let failWrite = true;
  let writes = 0;
  const state = {
    session: makeSession(ADMIN_MEMBER, true),
    sessionRevision: SESSION_REVISION,
  };
  const registry = {
    me: () => state.session,
    consoleAccess: () => {
      writes += 1;
      if (failWrite) throw new RequestError(503, 'unavailable');
      return { updated: true };
    },
  };
  const fixture = createFixture(t, { registry });
  await subscribe(fixture.gateway, ['access.set']);

  const failed = await send(fixture.gateway, makeRequest({
    body: {
      action: 'access.set',
      payload: { member: 'target-member', secret: 'payload-secret' },
    },
  }));
  assert.equal(failed.status, 503);
  assert.deepEqual(failed.body, { code: 'unavailable' });
  assert.equal(writes, 1);
  assert.equal(auditRows(fixture.gateway).some(row => row.event === 'access.set'), false);
  assert.equal(deliveryRows(fixture.gateway).length, 0);

  failWrite = false;
  const applied = await send(fixture.gateway, makeRequest({
    body: {
      action: 'access.set',
      payload: { member: 'target-member', secret: 'payload-secret' },
    },
  }));
  assert.equal(applied.status, 200);
  assert.deepEqual(applied.body.data, { updated: true });
  assert.equal(writes, 2);
  const audits = auditRows(fixture.gateway);
  const accessAudit = audits.find(row => row.event === 'access.set');
  assert.ok(accessAudit);
  const deliveries = deliveryRows(fixture.gateway);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].event, 'access.set');
  assert.equal(deliveries[0].audit_id, String(accessAudit.id));
  assert.equal(deliveries[0].at, accessAudit.at);
  assert.equal(JSON.stringify(audits).includes('payload-secret'), false);
});

test('enqueue errors and backpressure never roll back or fail the primary action', async t => {
  configureWebhooks(t);
  const dispatch = (ctx, action, payload) => {
    if (action.startsWith('webhook.')) return defaultDispatch(ctx, action, payload);
    if (action === 'test.publish') {
      ctx.audit('policy.publish', 'target-secret', 'published');
      ctx.db.prepare('INSERT INTO webhook_probe (value) VALUES (?)').run('committed');
      return { ok: true };
    }
    return defaultDispatch(ctx, action, payload);
  };
  const fixture = createFixture(t, { dispatch });
  await subscribe(fixture.gateway, ['policy.publish']);
  fixture.gateway.withDatabase(db => db.exec('CREATE TABLE webhook_probe (value TEXT NOT NULL)'));

  const longOrg = 'o'.repeat(129);
  fixture.state.session = {
    ...fixture.state.session,
    organization: { id: longOrg, label: 'Long Org' },
  };
  const configError = await send(fixture.gateway, makeRequest({
    body: { action: 'test.publish', payload: { secret: 'payload-secret' } },
  }));
  assert.equal(configError.status, 200);
  assert.deepEqual(configError.body.data, { ok: true });
  const probe = fixture.gateway.withDatabase(db =>
    db.prepare('SELECT value FROM webhook_probe').all().map(row => row.value));
  assert.deepEqual(probe, ['committed']);
  const audits = auditRows(fixture.gateway);
  assert.equal(audits.some(row => row.event === 'policy.publish' && row.org === longOrg), true);
  const failure = audits.find(row => row.event === 'webhook.enqueue.failed');
  assert.ok(failure);
  assert.equal(failure.org, longOrg);
  assert.equal(failure.target, 'console-webhook');
  assert.equal(failure.summary, 'event=policy.publish code=invalid-config');
  assert.equal(JSON.stringify(failure).includes('payload-secret'), false);
  assert.equal(JSON.stringify(failure).includes('target-secret'), false);
  assert.equal(deliveryRows(fixture.gateway).length, 0);

  fixture.state.session = { ...fixture.state.session, organization: { id: 'org-1', label: 'Org' } };
  fixture.gateway.runTransaction(({ db, now }) => {
    for (let index = 0; index < 200; index += 1) {
      enqueueWebhook({
        db,
        config: fixture.config,
        now: now + index,
        event: 'policy.publish',
        auditId: `seed-${index}`,
      });
    }
    return {};
  });
  assert.equal(deliveryRows(fixture.gateway).length, 200);
  const full = await send(fixture.gateway, makeRequest({
    body: { action: 'test.publish', payload: {} },
  }));
  assert.equal(full.status, 200);
  assert.deepEqual(full.body.data, { ok: true });
  const deliveriesAfter = deliveryRows(fixture.gateway);
  assert.equal(deliveriesAfter.length, 201);
  assert.equal(deliveriesAfter.filter(row => row.status === 'queued').length, 200);
  assert.equal(new Set(deliveriesAfter.map(row => row.delivery_id)).size, 201);
  const failedDelivery = deliveriesAfter.find(row => row.status === 'failed');
  assert.ok(failedDelivery);
  assert.equal(failedDelivery.reason, 'queue-full');
  assert.equal(failedDelivery.endpoint_id, 'primary');
  assert.equal(failedDelivery.event, 'policy.publish');
  assert.equal(failedDelivery.organization_id, 'org-1');
  assert.ok(Number.isSafeInteger(failedDelivery.settled_at));
  const allAudits = auditRows(fixture.gateway);
  const sourceAudit = allAudits.filter(
    row => row.event === 'policy.publish' && row.org === 'org-1',
  ).at(-1);
  assert.ok(sourceAudit);
  assert.equal(failedDelivery.audit_id, String(sourceAudit.id));
  const failureAudits = allAudits.filter(row => row.event === 'webhook.failed');
  assert.equal(failureAudits.length, 1);
  assert.equal(failureAudits[0].org, 'org-1');
  assert.equal(failureAudits[0].target, 'primary');
  assert.match(failureAudits[0].summary, new RegExp(
    `^delivery=${failedDelivery.delivery_id} endpoint=primary ` +
    'event=policy.publish status=failed code=none reason=queue-full$',
  ));
  const failureAuditText = JSON.stringify(failureAudits[0]);
  for (const value of [
    'payload-secret', 'target-secret', 'private-path', 's3cret-value',
  ]) {
    assert.equal(failureAuditText.includes(value), false, value);
  }
  const probes = fixture.gateway.withDatabase(db =>
    db.prepare('SELECT value FROM webhook_probe').all().map(row => row.value));
  assert.deepEqual(probes, ['committed', 'committed']);
});

test('webhook test retries deduplicate through the gateway without duplicate audit or delivery', async t => {
  configureWebhooks(t);
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    consoleStepUp: () => ({ verified: true, expiresAt: Date.now() + 60_000 }),
  };
  const fixture = createFixture(t, { auth });
  await subscribe(fixture.gateway, ['policy.publish', 'jobs.start']);
  const payload = {
    id: DEST.id,
    version: 1,
    event: 'policy.publish',
    confirmed: true,
    requestId: randomUUID(),
  };
  const first = await send(fixture.gateway, makeRequest({
    body: { action: 'webhook.test', payload },
  }));
  assert.equal(first.status, 200);
  const receipt = first.body.data.receipt;
  assert.equal(receipt.status, 'queued');
  const retried = await send(fixture.gateway, makeRequest({
    body: { action: 'webhook.test', payload },
  }));
  assert.equal(retried.status, 200);
  assert.equal(retried.body.data.receipt.id, receipt.id);
  assert.equal(retried.body.data.receipt.status, 'queued');
  assert.equal(deliveryRows(fixture.gateway).length, 1);
  const testAudits = auditRows(fixture.gateway).filter(row => row.event === 'webhook.test');
  assert.equal(testAudits.length, 1);
  assert.equal(testAudits[0].target, receipt.id);

  const mismatch = await send(fixture.gateway, makeRequest({
    body: {
      action: 'webhook.test',
      payload: { ...payload, event: 'jobs.start' },
    },
  }));
  assert.equal(mismatch.status, 409);
  assert.deepEqual(mismatch.body, { code: 'request-mismatch' });
  const invalid = await send(fixture.gateway, makeRequest({
    body: {
      action: 'webhook.test',
      payload: { ...payload, requestId: 'not-a-uuid', event: 'policy.publish' },
    },
  }));
  assert.equal(invalid.status, 400);
  assert.deepEqual(invalid.body, { code: 'invalid-payload' });
  const unconfirmed = await send(fixture.gateway, makeRequest({
    body: {
      action: 'webhook.test',
      payload: { ...payload, confirmed: false, requestId: randomUUID() },
    },
  }));
  assert.equal(unconfirmed.status, 400);
  assert.deepEqual(unconfirmed.body, { code: 'invalid-payload' });
  assert.equal(deliveryRows(fixture.gateway).length, 1);
  assert.equal(auditRows(fixture.gateway).filter(row => row.event === 'webhook.test').length, 1);
});

test('swallowed mandatory webhook writes fail closed through the gateway without revision or audit', async t => {
  configureWebhooks(t);

  const base = createFixture(t);
  await subscribe(base.gateway, ['policy.publish']);
  assert.equal(auditRows(base.gateway).filter(row => row.event === 'webhook.save').length, 1);
  base.gateway.withDatabase(db => db.exec(`
    CREATE TRIGGER test_swallow_endpoint_update BEFORE UPDATE ON console_webhook_endpoints
    WHEN OLD.organization_id = 'org-1'
    BEGIN SELECT RAISE(IGNORE); END;
  `));
  const failedSave = await send(base.gateway, makeRequest({
    body: {
      action: 'webhook.save',
      payload: { id: DEST.id, version: 1, enabled: false, events: ['jobs.start'] },
    },
  }));
  assert.equal(failedSave.status, 503);
  assert.deepEqual(failedSave.body, { code: 'unavailable' });
  assert.equal(auditRows(base.gateway).filter(row => row.event === 'webhook.save').length, 1);
  const afterFailedSave = await send(base.gateway, makeRequest());
  assert.equal(afterFailedSave.status, 200);
  assert.equal(afterFailedSave.body.data.version, 1);
  assert.equal(afterFailedSave.body.data.endpoints.length, 1);
  assert.equal(afterFailedSave.body.data.endpoints[0].enabled, true);
  assert.deepEqual(afterFailedSave.body.data.endpoints[0].events, ['policy.publish']);
  base.gateway.withDatabase(db => db.exec('DROP TRIGGER test_swallow_endpoint_update'));

  const saved = await send(base.gateway, makeRequest({
    body: {
      action: 'webhook.save',
      payload: { id: DEST.id, version: 1, enabled: false, events: ['jobs.start'] },
    },
  }));
  assert.equal(saved.status, 200);
  assert.equal(saved.body.data.version, 2);
  assert.equal(saved.body.data.endpoints[0].enabled, false);
  assert.deepEqual(saved.body.data.endpoints[0].events, ['jobs.start']);
  assert.equal(auditRows(base.gateway).filter(row => row.event === 'webhook.save').length, 2);

  base.gateway.withDatabase(db => db.exec(`
    CREATE TRIGGER test_swallow_endpoint_delete BEFORE DELETE ON console_webhook_endpoints
    WHEN OLD.organization_id = 'org-1'
    BEGIN SELECT RAISE(IGNORE); END;
  `));
  const failedDelete = await send(base.gateway, makeRequest({
    body: { action: 'webhook.delete', payload: { id: DEST.id, version: 2 } },
  }));
  assert.equal(failedDelete.status, 503);
  assert.deepEqual(failedDelete.body, { code: 'unavailable' });
  assert.equal(auditRows(base.gateway).filter(row => row.event === 'webhook.delete').length, 0);
  const afterFailedDelete = await send(base.gateway, makeRequest());
  assert.equal(afterFailedDelete.body.data.version, 2);
  assert.equal(afterFailedDelete.body.data.endpoints.length, 1);
  base.gateway.withDatabase(db => db.exec('DROP TRIGGER test_swallow_endpoint_delete'));

  const deleted = await send(base.gateway, makeRequest({
    body: { action: 'webhook.delete', payload: { id: DEST.id, version: 2 } },
  }));
  assert.equal(deleted.status, 200);
  assert.equal(deleted.body.data.version, 3);
  assert.deepEqual(deleted.body.data.endpoints, []);
  assert.equal(auditRows(base.gateway).filter(row => row.event === 'webhook.delete').length, 1);

  const fresh = createFixture(t);
  await send(fresh.gateway, makeRequest());
  fresh.gateway.withDatabase(db => db.exec(`
    CREATE TRIGGER test_swallow_state_insert BEFORE INSERT ON console_webhook_state
    WHEN NEW.organization_id = 'org-1'
    BEGIN SELECT RAISE(IGNORE); END;
  `));
  const failedState = await send(fresh.gateway, makeRequest({
    body: {
      action: 'webhook.save',
      payload: { id: DEST.id, version: 0, enabled: true, events: ['policy.publish'] },
    },
  }));
  assert.equal(failedState.status, 503);
  assert.deepEqual(failedState.body, { code: 'unavailable' });
  assert.equal(auditRows(fresh.gateway).filter(row => row.event === 'webhook.save').length, 0);
  const afterFailedState = await send(fresh.gateway, makeRequest());
  assert.equal(afterFailedState.body.data.version, 0);
  assert.equal(afterFailedState.body.data.endpoints.length, 0);
  fresh.gateway.withDatabase(db => db.exec('DROP TRIGGER test_swallow_state_insert'));

  fresh.gateway.withDatabase(db => db.exec(`
    CREATE TRIGGER test_swallow_endpoint_insert BEFORE INSERT ON console_webhook_endpoints
    WHEN NEW.organization_id = 'org-1'
    BEGIN SELECT RAISE(IGNORE); END;
  `));
  const failedInsert = await send(fresh.gateway, makeRequest({
    body: {
      action: 'webhook.save',
      payload: { id: DEST.id, version: 0, enabled: true, events: ['policy.publish'] },
    },
  }));
  assert.equal(failedInsert.status, 503);
  assert.deepEqual(failedInsert.body, { code: 'unavailable' });
  assert.equal(auditRows(fresh.gateway).filter(row => row.event === 'webhook.save').length, 0);
  const afterFailedInsert = await send(fresh.gateway, makeRequest());
  assert.equal(afterFailedInsert.body.data.version, 0);
  assert.equal(afterFailedInsert.body.data.endpoints.length, 0);
  fresh.gateway.withDatabase(db => db.exec('DROP TRIGGER test_swallow_endpoint_insert'));

  const savedFresh = await send(fresh.gateway, makeRequest({
    body: {
      action: 'webhook.save',
      payload: { id: DEST.id, version: 0, enabled: true, events: ['policy.publish'] },
    },
  }));
  assert.equal(savedFresh.status, 200);
  assert.equal(savedFresh.body.data.version, 1);
  assert.equal(savedFresh.body.data.endpoints[0].enabled, true);
  assert.equal(auditRows(fresh.gateway).filter(row => row.event === 'webhook.save').length, 1);

  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    consoleStepUp: () => ({ verified: true, expiresAt: Date.now() + 60_000 }),
  };
  const testFixture = createFixture(t, { auth });
  await subscribe(testFixture.gateway, ['policy.publish']);
  testFixture.gateway.withDatabase(db => db.exec(`
    CREATE TRIGGER test_swallow_marker_insert BEFORE INSERT ON console_webhook_test_requests
    WHEN NEW.organization_id = 'org-1'
    BEGIN SELECT RAISE(IGNORE); END;
  `));
  const testPayload = {
    id: DEST.id, version: 1, event: 'policy.publish', confirmed: true,
    requestId: randomUUID(),
  };
  const failedTest = await send(testFixture.gateway, makeRequest({
    body: { action: 'webhook.test', payload: testPayload },
  }));
  assert.equal(failedTest.status, 503);
  assert.deepEqual(failedTest.body, { code: 'unavailable' });
  assert.equal(deliveryRows(testFixture.gateway).length, 0);
  assert.equal(auditRows(testFixture.gateway).filter(row => row.event === 'webhook.test').length, 0);
  testFixture.gateway.withDatabase(db => db.exec('DROP TRIGGER test_swallow_marker_insert'));

  const retriedTest = await send(testFixture.gateway, makeRequest({
    body: { action: 'webhook.test', payload: testPayload },
  }));
  assert.equal(retriedTest.status, 200);
  assert.equal(retriedTest.body.data.receipt.status, 'queued');
  assert.equal(deliveryRows(testFixture.gateway).length, 1);
  assert.equal(auditRows(testFixture.gateway).filter(row => row.event === 'webhook.test').length, 1);
});

test('webhook worker settles with durable system audit and never touches the network', async t => {
  configureWebhooks(t);
  const dispatch = (ctx, action, payload) => {
    if (action.startsWith('webhook.')) return defaultDispatch(ctx, action, payload);
    if (action === 'test.publish') {
      ctx.audit('policy.publish', 'target-secret', 'published');
      return { ok: true };
    }
    return defaultDispatch(ctx, action, payload);
  };
  const fixture = createFixture(t, { dispatch });
  await subscribe(fixture.gateway, ['policy.publish']);
  const published = await send(fixture.gateway, makeRequest({
    body: { action: 'test.publish', payload: { secret: 'payload-secret' } },
  }));
  assert.equal(published.status, 200);
  const queued = deliveryRows(fixture.gateway);
  assert.equal(queued.length, 1);
  assert.equal(queued[0].status, 'queued');
  const sourceAudit = auditRows(fixture.gateway).find(row => row.event === 'policy.publish');
  assert.equal(queued[0].audit_id, String(sourceAudit.id));

  const originalFetch = globalThis.fetch;
  globalThis.fetch = () => {
    throw new Error('network must not be used');
  };
  t.after(() => {
    globalThis.fetch = originalFetch;
  });
  const posts = [];
  const worker = startWebhookDelivery({
    gateway: { runTransaction: fixture.gateway.runWebhookTransaction },
    config: fixture.config,
    intervalMs: 5,
    post: async (url, init) => {
      posts.push({ url, ...init });
      return { status: 204 };
    },
  });
  try {
    await waitFor(() => deliveryRows(fixture.gateway)[0]?.status === 'sent');
  } finally {
    await worker.close();
  }
  assert.equal(posts.length, 1);
  assert.equal(posts[0].url, DEST.url);
  const body = JSON.parse(posts[0].body);
  assert.equal(body.event, 'policy.publish');
  assert.equal(body.auditId, String(sourceAudit.id));
  assert.equal(JSON.stringify(body).includes('target-secret'), false);
  assert.equal(JSON.stringify(body).includes('payload-secret'), false);
  assert.equal(JSON.stringify(body).includes('private-path'), false);

  const audits = auditRows(fixture.gateway);
  const sent = audits.find(row => row.event === 'webhook.sent');
  assert.ok(sent);
  assert.equal(sent.actor, WEBHOOK_SYSTEM_ACTOR);
  assert.equal(sent.target, 'primary');
  assert.match(sent.summary, new RegExp(`^delivery=${queued[0].delivery_id} endpoint=primary ` +
    'event=policy.publish status=sent code=204 reason=none$'));
  assert.equal(sent.id > sourceAudit.id, true);
  const deliveries = deliveryRows(fixture.gateway);
  assert.equal(deliveries.length, 1);
  assert.equal(deliveries[0].status, 'sent');
  assert.equal(deliveries[0].audit_id, String(sourceAudit.id));
});

test('unsupported webhook tests are denied with exact responses, no delivery, and one reason-only audit each', async t => {
  configureWebhooks(t);
  const auth = {
    member: () => ADMIN_MEMBER,
    sessionRevision: () => SESSION_REVISION,
    consoleStepUp: () => ({ verified: true, expiresAt: Date.now() + 60_000 }),
  };
  const fixture = createFixture(t, { auth });
  await subscribe(fixture.gateway, ['policy.publish']);
  assert.equal(auditRows(fixture.gateway).filter(row => row.event === 'console.denied').length, 0);

  const unconfiguredRequestId = randomUUID();
  const unconfigured = await send(fixture.gateway, makeRequest({
    body: {
      action: 'webhook.test',
      payload: {
        id: 'not-configured',
        version: 1,
        event: 'policy.publish',
        confirmed: true,
        requestId: unconfiguredRequestId,
      },
    },
  }));
  assert.equal(unconfigured.status, 404);
  assert.deepEqual(unconfigured.body, { code: 'not-found' });

  const afterUnconfigured = auditRows(fixture.gateway)
    .filter(row => row.event === 'console.denied');
  assert.equal(afterUnconfigured.length, 1);
  assert.equal(afterUnconfigured[0].org, 'org-1');
  assert.equal(afterUnconfigured[0].target, 'webhook.test');
  assert.equal(afterUnconfigured[0].summary, 'code=not-found');
  assert.equal(deliveryRows(fixture.gateway).length, 0);
  assert.equal(auditRows(fixture.gateway).some(row => row.event === 'webhook.test'), false);

  const unsubscribedRequestId = randomUUID();
  const unsubscribed = await send(fixture.gateway, makeRequest({
    body: {
      action: 'webhook.test',
      payload: {
        id: DEST.id,
        version: 1,
        event: 'jobs.start',
        confirmed: true,
        requestId: unsubscribedRequestId,
      },
    },
  }));
  assert.equal(unsubscribed.status, 409);
  assert.deepEqual(unsubscribed.body, { code: 'not-subscribed' });

  const denied = auditRows(fixture.gateway).filter(row => row.event === 'console.denied');
  assert.equal(denied.length, 2);
  assert.equal(denied[0].id, afterUnconfigured[0].id);
  assert.equal(denied[0].org, 'org-1');
  assert.equal(denied[0].target, 'webhook.test');
  assert.equal(denied[0].summary, 'code=not-found');
  assert.equal(denied[1].org, 'org-1');
  assert.equal(denied[1].target, 'webhook.test');
  assert.equal(denied[1].summary, 'code=not-subscribed');
  assert.equal(deliveryRows(fixture.gateway).length, 0);
  assert.equal(auditRows(fixture.gateway).some(row => row.event === 'webhook.test'), false);

  const serialized = JSON.stringify(denied);
  for (const value of [
    unconfiguredRequestId, unsubscribedRequestId,
    DEST.url, DEST.secret, 'private-path', 'token-123', 's3cret-value',
    ADMIN_MEMBER.id, ADMIN_MEMBER.issuer, ADMIN_MEMBER.subject,
  ]) {
    assert.equal(serialized.includes(value), false, value);
  }
  for (const row of denied) {
    assert.match(row.summary, /^code=(?:not-found|not-subscribed)$/);
  }
});
