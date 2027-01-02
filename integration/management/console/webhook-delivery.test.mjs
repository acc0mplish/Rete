import test from 'node:test';
import assert from 'node:assert/strict';
import { createHmac } from 'node:crypto';
import { DatabaseSync } from 'node:sqlite';
import { startWebhookDelivery } from './webhook-delivery.mjs';
import { claimWebhook, enqueueWebhook, settleWebhook, webhooks } from './webhooks.mjs';

const sleep = (ms) => new Promise((resolve) => setTimeout(resolve, ms));

async function waitFor(predicate, timeoutMs = 1000) {
  const deadline = Date.now() + timeoutMs;
  while (!predicate()) {
    if (Date.now() >= deadline) throw new Error('timed out waiting for condition');
    await sleep(5);
  }
}

function makeHarness(claims = []) {
  const queue = claims.map((claim) => ({ ...claim }));
  const claimed = [];
  const settled = [];
  const audits = [];
  const state = { asyncTransactions: 0 };
  let clock = 1_700_000_000_000;
  const audit = (event, target, summary) => {
    audits.push({ event, target, summary });
  };

  const claimHandler = ({ db, config, now, audit: contextAudit }) => {
    const next = queue.shift();
    if (!next) return null;
    claimed.push({ ...next, now, audit: contextAudit });
    return { ...next };
  };

  const settleHandler = ({ db, config, now, audit: contextAudit }, receipt) => {
    settled.push({ receipt: { ...receipt }, audit: contextAudit, now });
    return receipt;
  };

  const gateway = {
    runTransaction(callback) {
      const context = { db: { test: true }, now: clock++, audit };
      const result = callback(context);
      if (result && typeof result.then === 'function') state.asyncTransactions += 1;
      return result;
    },
  };

  return {
    claimed,
    settled,
    audits,
    audit,
    state,
    gateway,
    claimHandler,
    settleHandler,
    push(claim) {
      queue.push({ ...claim });
    },
  };
}

function startDelivery(claims, { config = {}, post, intervalMs = 5, audit, gateway } = {}) {
  const harness = makeHarness(claims);
  const postCalls = [];
  const transport = post ?? (async () => ({ status: 200 }));
  const worker = startWebhookDelivery({
    gateway: gateway ?? harness.gateway,
    config,
    intervalMs,
    audit,
    claim: harness.claimHandler,
    settle: harness.settleHandler,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return transport(url, init);
    },
  });
  return { worker, harness, postCalls };
}

const claimFor = (overrides = {}) => ({
  id: 'receipt-1',
  url: 'https://hooks.example.test/rete',
  body: '{"event":"connection.requested"}',
  ...overrides,
});

const DESTINATION = Object.freeze({
  id: 'endpoint-primary',
  label: 'Primary endpoint',
  url: 'https://hooks.example.test/rete',
  secret: 'server-only-secret',
});

function useDestinations(t, destinations = [DESTINATION]) {
  const previous = process.env.RETE_CONSOLE_WEBHOOKS_JSON;
  process.env.RETE_CONSOLE_WEBHOOKS_JSON = JSON.stringify(destinations);
  t.after(() => {
    if (previous === undefined) delete process.env.RETE_CONSOLE_WEBHOOKS_JSON;
    else process.env.RETE_CONSOLE_WEBHOOKS_JSON = previous;
  });
}

function createWebhookBackend(extraConfig = {}) {
  const db = new DatabaseSync(':memory:');
  db.exec(`
    CREATE TABLE audit_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      event TEXT NOT NULL,
      target TEXT NOT NULL,
      summary TEXT NOT NULL
    );
  `);
  const config = { ...extraConfig, organization: { id: 'org-webhook-test' } };
  const audits = [];
  const audit = (event, target, summary) => {
    audits.push({ event, target, summary });
    db.prepare('INSERT INTO audit_events (event, target, summary) VALUES (?, ?, ?)')
      .run(event, target, summary);
  };
  let clock = 1_700_000_000_000;
  const nextNow = () => clock++;
  const transaction = (withAudit = true) => ({
    db,
    config,
    now: nextNow(),
    ...(withAudit ? { audit } : {}),
  });
  webhooks({ ...transaction(), admin: true, actorKey: 'admin-test' }, 'webhook.save', {
    id: DESTINATION.id, version: 0, enabled: true, events: ['connection.requested'],
  });
  const queued = enqueueWebhook({
    ...transaction(), event: 'connection.requested', auditId: 'audit-1',
  });
  audits.length = 0;
  return {
    db,
    config,
    audit,
    audits,
    nextNow,
    queued,
    transaction,
    gateway(withAudit = true) {
      return {
        runTransaction(callback) {
          return callback(transaction(withAudit));
        },
      };
    },
  };
}

test('delivers a signed 2xx payload and settles sent without echoing the secret', async () => {
  const body = '{"event":"connection.requested","subject":"device-1"}';
  const secret = 'server-only-webhook-secret';
  const url = 'https://hooks.example.test/rete/inbound';
  const { worker, harness, postCalls } = startDelivery(
    [claimFor({ id: 'receipt-signed', url, secret, body })],
  );

  try {
    await waitFor(() => harness.settled.length === 1);
  } finally {
    await worker.close();
  }

  assert.equal(harness.claimed.length, 1);
  assert.equal(harness.state.asyncTransactions, 0);
  assert.equal(postCalls.length, 1);

  const sent = postCalls[0];
  assert.equal(sent.url, url);
  assert.equal(sent.method, 'POST');
  assert.equal(sent.redirect, 'manual');
  assert.equal(sent.body, body);
  assert.equal(sent.headers['content-type'], 'application/json');
  assert.ok(sent.signal instanceof AbortSignal);

  const expected = createHmac('sha256', secret).update(body, 'utf8').digest('hex');
  assert.equal(sent.headers['x-webhook-signature'], `sha256=${expected}`);
  assert.ok(!JSON.stringify(sent.headers).includes(secret));
  assert.ok(!sent.body.includes(secret));

  assert.deepEqual(harness.settled[0].receipt, {
    id: 'receipt-signed',
    code: 200,
    reason: null,
  });
  assert.equal(harness.claimed[0].audit, harness.audit);
  assert.equal(harness.settled[0].audit, harness.audit);
});

test('does not add a signature when no server secret is configured', async () => {
  const { worker, harness, postCalls } = startDelivery([claimFor({ id: 'receipt-unsigned' })]);

  try {
    await waitFor(() => harness.settled.length === 1);
  } finally {
    await worker.close();
  }

  assert.equal(postCalls.length, 1);
  assert.equal(postCalls[0].headers['x-webhook-signature'], undefined);
  assert.deepEqual(harness.settled[0].receipt, {
    id: 'receipt-unsigned',
    code: 200,
    reason: null,
  });
});

test('maps HTTP responses, redirects, invalid responses, and response size bounds', async (t) => {
  const cases = [
    {
      name: 'accepts a 201 streamed body',
      makeResponse: () => new Response('ok', { status: 201 }),
      expected: { code: 201, reason: null },
    },
    {
      name: 'fails 5xx with a fixed transport reason',
      makeResponse: () => ({ status: 503 }),
      expected: { code: 503, reason: 'transport-error' },
    },
    {
      name: 'does not follow a 302',
      makeResponse: () => ({ status: 302, headers: { location: 'https://elsewhere.example.test/' } }),
      expected: { code: 302, reason: 'redirect' },
    },
    {
      name: 'fails a response that reported a followed redirect',
      makeResponse: () => ({ status: 200, redirected: true }),
      expected: { code: null, reason: 'redirect' },
    },
    {
      name: 'fails a response without a valid status',
      makeResponse: () => ({}),
      expected: { code: null, reason: 'invalid-response' },
    },
    {
      name: 'fails a response whose content-length exceeds the bound',
      makeResponse: () => ({
        status: 200,
        headers: { 'content-length': '20' },
        body: 'x'.repeat(20),
      }),
      config: { maxResponseBytes: 10 },
      expected: { code: null, reason: 'response-too-large' },
    },
    {
      name: 'fails a streamed response that exceeds the bound',
      makeResponse: () => {
        const stream = new ReadableStream({
          start(controller) {
            controller.enqueue(new Uint8Array(3));
            controller.enqueue(new TextEncoder().encode('abcd'));
            controller.close();
          },
        });
        return new Response(stream, { status: 200 });
      },
      config: { maxResponseBytes: 6 },
      expected: { code: null, reason: 'response-too-large' },
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { worker, harness, postCalls } = startDelivery([claimFor({ id: `receipt-${item.name}` })], {
        config: item.config,
        post: async () => item.makeResponse(),
      });

      try {
        await waitFor(() => harness.settled.length === 1);
      } finally {
        await worker.close();
      }

      assert.equal(postCalls.length, 1);
      assert.deepEqual(harness.settled[0].receipt, {
        id: `receipt-${item.name}`,
        ...item.expected,
      });
    });
  }
});

test('maps transport failures and timeouts to failed settlements without raw details', async (t) => {
  await t.test('network failure', async () => {
    const { worker, harness } = startDelivery([claimFor({ id: 'receipt-network' })], {
      post: async () => {
        throw new Error('connect failed https://hooks.example.test/?token=server-secret');
      },
    });

    try {
      await waitFor(() => harness.settled.length === 1);
    } finally {
      await worker.close();
    }

    assert.deepEqual(harness.settled[0].receipt, {
      id: 'receipt-network',
      code: null,
      reason: 'network-error',
    });
  });

  await t.test('timeout', async () => {
    const { worker, harness, postCalls } = startDelivery([claimFor({ id: 'receipt-timeout' })], {
      config: { timeoutMs: 20 },
      post: () => new Promise(() => {}),
    });

    try {
      await waitFor(() => harness.settled.length === 1);
    } finally {
      await worker.close();
    }

    assert.equal(postCalls.length, 1);
    assert.equal(postCalls[0].signal.aborted, true);
    assert.deepEqual(harness.settled[0].receipt, {
      id: 'receipt-timeout',
      code: null,
      reason: 'timeout',
    });
  });
});

test('rejects unprovisioned URL shapes and invalid payloads before posting', async (t) => {
  const cases = [
    {
      name: 'http by default',
      claim: claimFor({ url: 'http://hooks.example.test/rete' }),
      expected: 'transport-error',
    },
    {
      name: 'http even with unsafe allowHttp option',
      claim: claimFor({ url: 'http://hooks.example.test/rete' }),
      config: { allowHttp: true, allowInsecureHttp: true, webhookAllowHttp: true },
      expected: 'transport-error',
    },
    {
      name: 'non-http scheme',
      claim: claimFor({ url: 'ftp://hooks.example.test/rete' }),
      expected: 'transport-error',
    },
    {
      name: 'credentials',
      claim: claimFor({ url: 'https://user:pass@hooks.example.test/rete' }),
      expected: 'transport-error',
    },
    {
      name: 'bare credentials marker',
      claim: claimFor({ url: 'https://@hooks.example.test/rete' }),
      expected: 'transport-error',
    },
    {
      name: 'query',
      claim: claimFor({ url: 'https://hooks.example.test/rete?token=1' }),
      expected: 'transport-error',
    },
    {
      name: 'empty query',
      claim: claimFor({ url: 'https://hooks.example.test/rete?' }),
      expected: 'transport-error',
    },
    {
      name: 'hash',
      claim: claimFor({ url: 'https://hooks.example.test/rete#frag' }),
      expected: 'transport-error',
    },
    {
      name: 'malformed URL',
      claim: claimFor({ url: '/relative/path' }),
      expected: 'transport-error',
    },
    {
      name: 'non-string payload',
      claim: claimFor({ body: { event: 'connection.requested' } }),
      expected: 'transport-error',
    },
    {
      name: 'oversized payload',
      claim: claimFor({ body: '{"event":"connection.requested"}' }),
      config: { maxRequestBytes: 5 },
      expected: 'transport-error',
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async () => {
      const { worker, harness, postCalls } = startDelivery(
        [{ ...item.claim, id: `receipt-${item.name}` }],
        { config: item.config },
      );

      try {
        await waitFor(() => harness.settled.length === 1);
      } finally {
        await worker.close();
      }

      assert.equal(postCalls.length, 0);
      assert.deepEqual(harness.settled[0].receipt, {
        id: `receipt-${item.name}`,
        code: null,
        reason: item.expected,
      });
    });
  }
});

test('registration and delivery apply the same destination URL validation', async (t) => {
  const cases = [
    {
      name: 'valid https destination',
      url: 'https://hooks.example.test/rete',
      accepted: true,
      masked: 'hooks.example.test',
    },
    {
      name: 'valid https destination with port',
      url: 'https://hooks.example.test:8443/rete',
      accepted: true,
      masked: 'hooks.example.test:8443',
    },
    {
      name: 'http destination',
      url: 'http://hooks.example.test/rete',
      accepted: false,
    },
    {
      name: 'empty userinfo',
      url: 'https://@hooks.example.test/rete',
      accepted: false,
    },
    {
      name: 'empty authority with canonicalized host',
      url: 'https:///hooks.example.test/rete',
      accepted: false,
    },
    {
      name: 'missing authority',
      url: 'https:///rete',
      accepted: false,
    },
    {
      name: 'backslash in URL',
      url: 'https://hooks.example.test\\rete',
      accepted: false,
    },
    {
      name: 'query string',
      url: 'https://hooks.example.test/rete?token=1',
      accepted: false,
    },
    {
      name: 'empty query string',
      url: 'https://hooks.example.test/rete?',
      accepted: false,
    },
    {
      name: 'fragment',
      url: 'https://hooks.example.test/rete#frag',
      accepted: false,
    },
    {
      name: 'control character',
      url: 'https://hooks.example.test/rete\n',
      accepted: false,
    },
    {
      name: 'out-of-range port',
      url: 'https://hooks.example.test:99999/rete',
      accepted: false,
    },
    {
      name: 'missing host',
      url: 'https://:443/rete',
      accepted: false,
    },
  ];

  for (const item of cases) {
    await t.test(item.name, async (subtest) => {
      useDestinations(subtest, [{ id: 'primary', label: 'Primary', url: item.url }]);
      const db = new DatabaseSync(':memory:');
      try {
        const list = webhooks({
          db,
          config: { organization: { id: 'org-parity' } },
          actorKey: 'admin-test',
          now: 1_700_000_000_000,
          admin: true,
          audit() {},
        }, 'webhook.list', {});
        assert.equal(list.destinations.length === 1, item.accepted);
        if (item.accepted) {
          assert.equal(list.destinations[0].masked, item.masked);
        } else {
          assert.deepEqual(list.destinations, []);
        }
      } finally {
        db.close();
      }

      const { worker, harness, postCalls } = startDelivery(
        [claimFor({ id: `receipt-parity-${item.name}`, url: item.url })],
      );
      try {
        await waitFor(() => harness.settled.length === 1);
      } finally {
        await worker.close();
      }
      assert.equal(postCalls.length, item.accepted ? 1 : 0);
      if (item.accepted) {
        assert.equal(postCalls[0].url, item.url);
      }
      assert.deepEqual(harness.settled[0].receipt, {
        id: `receipt-parity-${item.name}`,
        code: item.accepted ? 200 : null,
        reason: item.accepted ? null : 'transport-error',
      });
    });
  }
});

test('denies HTTP even when unsafe configuration enables it', async () => {
  const url = 'http://127.0.0.1:43123/hook';
  const { worker, harness, postCalls } = startDelivery([claimFor({ id: 'receipt-http', url })], {
    config: { allowHttp: true, allowInsecureHttp: true, webhookAllowHttp: true },
  });

  try {
    await waitFor(() => harness.settled.length === 1);
  } finally {
    await worker.close();
  }

  assert.equal(postCalls.length, 0);
  assert.deepEqual(harness.settled[0].receipt, {
    id: 'receipt-http',
    code: null,
    reason: 'transport-error',
  });
});

test('claims one delivery at a time and continues only after settlement', async () => {
  const releases = [];
  const { worker, harness, postCalls } = startDelivery(
    [
      claimFor({ id: 'receipt-first', url: 'https://hooks.example.test/one' }),
      claimFor({ id: 'receipt-second', url: 'https://hooks.example.test/two' }),
    ],
    {
      post: (url, init) =>
        new Promise((resolve) => {
          releases.push(() => resolve({ status: 200 }));
        }),
    },
  );

  try {
    await waitFor(() => postCalls.length === 1);
    await sleep(30);
    assert.equal(harness.claimed.length, 1);
    assert.equal(postCalls.length, 1);
    assert.equal(harness.settled.length, 0);

    releases.shift()();
    await waitFor(() => postCalls.length === 2);
    assert.equal(harness.claimed.length, 2);
    assert.equal(harness.settled.length, 1);
    assert.equal(postCalls[1].url, 'https://hooks.example.test/two');

    releases.shift()();
    await waitFor(() => harness.settled.length === 2);
    assert.deepEqual(
      harness.settled.map((entry) => entry.receipt),
      [
        { id: 'receipt-first', code: 200, reason: null },
        { id: 'receipt-second', code: 200, reason: null },
      ],
    );
  } finally {
    await worker.close();
  }
});

test('aborts an in-flight delivery on close and settles failed before resolving', async () => {
  let release;
  const { worker, harness, postCalls } = startDelivery([claimFor({ id: 'receipt-shutdown' })], {
    post: () =>
      new Promise((resolve) => {
        release = () => resolve({ status: 200 });
      }),
  });

  try {
    await waitFor(() => typeof release === 'function');
    const closing = worker.close();
    assert.equal(postCalls[0].signal.aborted, true);
    await closing;

    assert.equal(harness.claimed.length, 1);
    assert.equal(harness.settled.length, 1);
    assert.deepEqual(harness.settled[0].receipt, {
      id: 'receipt-shutdown',
      code: null,
      reason: 'transport-error',
    });

    release();
    harness.push(claimFor({ id: 'receipt-after-close' }));
    await sleep(25);
    assert.equal(harness.claimed.length, 1);
    assert.equal(harness.settled.length, 1);
  } finally {
    await worker.close();
  }
});

test('settles failed when shutdown wins the race with a pending claim transaction', async () => {
  let resolveClaim;
  let transactions = 0;
  const gateway = {
    runTransaction(callback) {
      const result = callback({ db: { test: true }, now: 9000 + transactions++ });
      if (result && typeof result === 'object' && typeof result.url === 'string') {
        return new Promise((resolve) => {
          resolveClaim = () => resolve(result);
        });
      }
      return result;
    },
  };
  const { worker, harness, postCalls } = startDelivery(
    [claimFor({ id: 'receipt-pending-claim' })],
    { gateway },
  );

  try {
    await waitFor(() => typeof resolveClaim === 'function');
    const closing = worker.close();
    resolveClaim();
    await closing;

    assert.equal(postCalls.length, 0);
    assert.equal(harness.claimed.length, 1);
    assert.equal(harness.settled.length, 1);
    assert.deepEqual(harness.settled[0].receipt, {
      id: 'receipt-pending-claim',
      code: null,
      reason: 'transport-error',
    });
  } finally {
    await worker.close();
  }
});

test('does nothing without a claim and close is idempotent', async () => {
  let posts = 0;
  const { worker, harness } = startDelivery([], {
    intervalMs: 5,
    post: async () => {
      posts += 1;
      return { status: 200 };
    },
  });

  await sleep(25);
  const first = worker.close();
  const second = worker.close();
  assert.equal(first, second);
  await first;

  assert.equal(posts, 0);
  assert.equal(harness.claimed.length, 0);
  assert.equal(harness.settled.length, 0);
});

test('actual webhook claim and settlement persist durable audit through the transaction context', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend();
  t.after(() => backend.db.close());
  const postCalls = [];
  const worker = startWebhookDelivery({
    gateway: backend.gateway(),
    config: backend.config,
    intervalMs: 5,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 204 };
    },
  });

  try {
    await waitFor(() => backend.audits.some((entry) => entry.event === 'webhook.sent'));
  } finally {
    await worker.close();
  }

  assert.equal(backend.queued.length, 1);
  assert.equal(postCalls.length, 1);
  const sent = backend.audits.find((entry) => entry.event === 'webhook.sent');
  assert.equal(sent.target, DESTINATION.id);
  assert.match(sent.summary, new RegExp(`delivery=${backend.queued[0].id}`));
  assert.match(sent.summary, /status=sent/);

  const durable = backend.db.prepare(
    'SELECT event, target, summary FROM audit_events WHERE event = ?',
  ).all('webhook.sent');
  assert.equal(durable.length, 1);
  assert.equal(durable[0].target, DESTINATION.id);
  assert.match(durable[0].summary, /status=sent/);

  const row = backend.db.prepare(
    'SELECT status, code, reason FROM console_webhook_deliveries WHERE delivery_id = ?',
  ).get(backend.queued[0].id);
  assert.deepEqual({ ...row }, { status: 'sent', code: 204, reason: null });
});

test('claim and settlement handlers both receive the transaction audit callback', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend();
  t.after(() => backend.db.close());
  const received = [];
  const unreachableFallback = () => {
    throw new Error('audit option must not replace the transaction audit callback');
  };
  const worker = startWebhookDelivery({
    gateway: backend.gateway(),
    config: backend.config,
    intervalMs: 5,
    audit: unreachableFallback,
    claim: (context) => {
      received.push({ handler: 'claim', audit: context.audit });
      return claimWebhook(context);
    },
    settle: (context, receipt) => {
      received.push({ handler: 'settle', audit: context.audit });
      return settleWebhook(context, receipt);
    },
    post: async () => ({ status: 200 }),
  });

  try {
    await waitFor(() => backend.audits.some((entry) => entry.event === 'webhook.sent'));
  } finally {
    await worker.close();
  }

  assert.deepEqual(received.map((entry) => entry.handler), ['claim', 'settle']);
  assert.equal(received[0].audit, backend.audit);
  assert.equal(received[1].audit, backend.audit);
});

test('real webhook handlers require a transaction audit callback', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend();
  t.after(() => backend.db.close());
  const errors = [];
  let posts = 0;
  const worker = startWebhookDelivery({
    gateway: backend.gateway(false),
    config: backend.config,
    intervalMs: 5,
    post: async () => {
      posts += 1;
      return { status: 200 };
    },
    onError: (code) => errors.push(code),
  });

  try {
    await waitFor(() => errors.includes('claim_failed'));
  } finally {
    await worker.close();
  }

  assert.equal(posts, 0);
  assert.equal(backend.audits.length, 0);
  const row = backend.db.prepare(
    'SELECT status FROM console_webhook_deliveries WHERE delivery_id = ?',
  ).get(backend.queued[0].id);
  assert.equal(row.status, 'queued');
});

test('retries settlement transactions after first and second failures without resending', async () => {
  const harness = makeHarness([claimFor({ id: 'receipt-settle-retry' })]);
  const postCalls = [];
  const errors = [];
  let transactions = 0;
  let settleAttempts = 0;
  const settleHandler = (context, receipt) => {
    settleAttempts += 1;
    const settled = harness.settleHandler(context, receipt);
    if (settleAttempts <= 2) {
      // The record may already be applied before the transaction reports failure.
      throw new Error('settle failed https://hooks.example.test/?token=server-secret');
    }
    return settled;
  };
  const gateway = {
    runTransaction(callback) {
      transactions += 1;
      const context = {
        db: { test: true },
        now: 1_700_000_000_000 + transactions,
        audit: harness.audit,
      };
      try {
        return callback(context);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
  const worker = startWebhookDelivery({
    gateway,
    config: {},
    intervalMs: 50,
    claim: harness.claimHandler,
    settle: settleHandler,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 200 };
    },
    onError: (code) => errors.push(code),
  });

  try {
    await waitFor(() => settleAttempts === 3 && harness.settled.length === 3);
  } finally {
    await worker.close();
  }

  assert.equal(postCalls.length, 1);
  assert.equal(harness.claimed.length, 1);
  assert.equal(harness.claimed[0].audit, harness.audit);
  assert.equal(settleAttempts, 3);
  assert.deepEqual(errors, []);
  assert.deepEqual(
    harness.settled.map((entry) => entry.receipt),
    [
      { id: 'receipt-settle-retry', code: 200, reason: null },
      { id: 'receipt-settle-retry', code: 200, reason: null },
      { id: 'receipt-settle-retry', code: 200, reason: null },
    ],
  );
});

test('reports settle_failed once after bounded settlement retries are exhausted', async () => {
  const harness = makeHarness([claimFor({ id: 'receipt-settle-permanent' })]);
  const postCalls = [];
  const errors = [];
  let transactions = 0;
  let settleAttempts = 0;
  const settleHandler = () => {
    settleAttempts += 1;
    throw new Error('settle failed https://hooks.example.test/?token=server-secret');
  };
  const gateway = {
    runTransaction(callback) {
      transactions += 1;
      const context = {
        db: { test: true },
        now: 1_700_000_000_000 + transactions,
        audit: harness.audit,
      };
      try {
        return callback(context);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
  const worker = startWebhookDelivery({
    gateway,
    config: {},
    intervalMs: 5,
    claim: harness.claimHandler,
    settle: settleHandler,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 200 };
    },
    onError: (code) => errors.push(code),
  });

  try {
    await waitFor(() => errors.includes('settle_failed'));
    await sleep(25);
  } finally {
    await worker.close();
  }

  assert.equal(postCalls.length, 1);
  assert.equal(harness.claimed.length, 1);
  assert.equal(settleAttempts, 3);
  assert.equal(harness.settled.length, 0);
  assert.deepEqual(errors, ['settle_failed']);
});

test('close waits for in-flight settlement retries without allowing new claims', async () => {
  const harness = makeHarness([claimFor({ id: 'receipt-settle-close' })]);
  const postCalls = [];
  const errors = [];
  let transactions = 0;
  let settleAttempts = 0;
  let releaseFinalSettle;
  const settleHandler = (context, receipt) => {
    settleAttempts += 1;
    if (settleAttempts <= 2) return Promise.reject(new Error('transient settle failure'));
    return new Promise((resolve, reject) => {
      releaseFinalSettle = () => {
        Promise.resolve()
          .then(() => harness.settleHandler(context, receipt))
          .then(resolve, reject);
      };
    });
  };
  const gateway = {
    runTransaction(callback) {
      transactions += 1;
      const context = {
        db: { test: true },
        now: 1_700_000_000_000 + transactions,
        audit: harness.audit,
      };
      try {
        return callback(context);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
  const worker = startWebhookDelivery({
    gateway,
    config: {},
    intervalMs: 5,
    claim: harness.claimHandler,
    settle: settleHandler,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 200 };
    },
    onError: (code) => errors.push(code),
  });

  try {
    await waitFor(() => settleAttempts === 3);
    let closed = false;
    const closing = worker.close().then(() => {
      closed = true;
    });
    await sleep(10);
    assert.equal(closed, false);
    assert.equal(harness.settled.length, 0);

    releaseFinalSettle();
    await closing;

    assert.equal(closed, true);
    assert.equal(postCalls.length, 1);
    assert.equal(harness.claimed.length, 1);
    assert.equal(settleAttempts, 3);
    assert.deepEqual(errors, []);
    assert.deepEqual(harness.settled.map((entry) => entry.receipt), [
      { id: 'receipt-settle-close', code: 200, reason: null },
    ]);

    harness.push(claimFor({ id: 'receipt-after-close-retry' }));
    await sleep(25);
    assert.equal(harness.claimed.length, 1);
    assert.equal(harness.settled.length, 1);
  } finally {
    await worker.close();
  }
});

test('actual handlers settle after transient transaction failures without resending', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend();
  t.after(() => backend.db.close());
  const postCalls = [];
  let transactions = 0;
  const gateway = {
    runTransaction(callback) {
      transactions += 1;
      const context = backend.transaction();
      if (transactions === 2 || transactions === 3) {
        return Promise.reject(new Error('settlement transaction unavailable'));
      }
      return callback(context);
    },
  };
  const worker = startWebhookDelivery({
    gateway,
    config: backend.config,
    intervalMs: 5,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 204 };
    },
  });

  try {
    await waitFor(() => backend.audits.some((entry) => entry.event === 'webhook.sent'));
  } finally {
    await worker.close();
  }

  assert.equal(backend.queued.length, 1);
  assert.equal(postCalls.length, 1);
  assert.ok(transactions >= 4);
  const sentAudits = backend.db.prepare(
    'SELECT event, target, summary FROM audit_events WHERE event = ?',
  ).all('webhook.sent');
  assert.equal(sentAudits.length, 1);
  assert.equal(sentAudits[0].target, DESTINATION.id);
  const row = backend.db.prepare(
    'SELECT status, code, reason FROM console_webhook_deliveries WHERE delivery_id = ?',
  ).get(backend.queued[0].id);
  assert.deepEqual({ ...row }, { status: 'sent', code: 204, reason: null });
});

test('actual settlement retries after a swallowed SQLite update without resending', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend();
  t.after(() => backend.db.close());
  backend.db.exec(`
    CREATE TRIGGER swallow_settle_update BEFORE UPDATE ON console_webhook_deliveries
    WHEN OLD.status = 'delivering' AND NEW.status IN ('sent', 'failed')
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  const postCalls = [];
  const errors = [];
  let swallowed = false;
  const gateway = {
    runTransaction(callback) {
      try {
        return backend.gateway().runTransaction(callback);
      } catch (error) {
        if (!swallowed) {
          swallowed = true;
          backend.db.exec('DROP TRIGGER swallow_settle_update');
        }
        return Promise.reject(error);
      }
    },
  };
  const worker = startWebhookDelivery({
    gateway,
    config: backend.config,
    intervalMs: 5,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 204 };
    },
    onError: (code) => errors.push(code),
  });

  try {
    await waitFor(() => backend.audits.some((entry) => entry.event === 'webhook.sent'));
  } finally {
    await worker.close();
  }

  assert.equal(swallowed, true);
  assert.equal(postCalls.length, 1);
  assert.equal(backend.queued.length, 1);
  assert.deepEqual(errors, []);
  const sentAudits = backend.db.prepare(
    'SELECT event, target, summary FROM audit_events WHERE event = ?',
  ).all('webhook.sent');
  assert.equal(sentAudits.length, 1);
  assert.equal(sentAudits[0].target, DESTINATION.id);
  assert.equal(backend.audits.filter((entry) => entry.event === 'webhook.failed').length, 0);
  const row = backend.db.prepare(
    'SELECT status, code, reason FROM console_webhook_deliveries WHERE delivery_id = ?',
  ).get(backend.queued[0].id);
  assert.deepEqual({ ...row }, { status: 'sent', code: 204, reason: null });
});

test('actual settlement reports settle_failed after a persistently swallowed update with one HTTP', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend();
  t.after(() => backend.db.close());
  backend.db.exec(`
    CREATE TRIGGER swallow_settle_forever BEFORE UPDATE ON console_webhook_deliveries
    WHEN OLD.status = 'delivering' AND NEW.status IN ('sent', 'failed')
    BEGIN SELECT RAISE(IGNORE); END;
  `);
  const postCalls = [];
  const errors = [];
  const gateway = {
    runTransaction(callback) {
      try {
        return backend.gateway().runTransaction(callback);
      } catch (error) {
        return Promise.reject(error);
      }
    },
  };
  const worker = startWebhookDelivery({
    gateway,
    config: backend.config,
    intervalMs: 5,
    post: async (url, init) => {
      postCalls.push({ url, ...init });
      return { status: 204 };
    },
    onError: (code) => errors.push(code),
  });

  try {
    await waitFor(() => errors.includes('settle_failed'));
    await sleep(25);
  } finally {
    await worker.close();
  }

  assert.equal(postCalls.length, 1);
  assert.equal(backend.queued.length, 1);
  assert.deepEqual(errors, ['settle_failed']);
  assert.equal(backend.audits.filter((entry) => entry.event === 'webhook.sent').length, 0);
  assert.equal(backend.audits.filter((entry) => entry.event === 'webhook.failed').length, 0);
  const row = backend.db.prepare(
    'SELECT status, code, reason FROM console_webhook_deliveries WHERE delivery_id = ?',
  ).get(backend.queued[0].id);
  assert.deepEqual({ ...row }, { status: 'delivering', code: null, reason: null });
});

test('actual settlement marks a 2xx response with a transport error as failed', async (t) => {
  useDestinations(t);
  const backend = createWebhookBackend({ maxResponseBytes: 5 });
  t.after(() => backend.db.close());
  const worker = startWebhookDelivery({
    gateway: backend.gateway(),
    config: backend.config,
    intervalMs: 5,
    post: async () => ({
      status: 200,
      headers: { 'content-length': '10' },
      body: '0123456789',
    }),
  });

  try {
    await waitFor(() => backend.audits.some((entry) => entry.event === 'webhook.failed'));
  } finally {
    await worker.close();
  }

  const failed = backend.audits.find((entry) => entry.event === 'webhook.failed');
  assert.equal(failed.target, DESTINATION.id);
  assert.match(failed.summary, /reason=response-too-large/);
  const row = backend.db.prepare(
    'SELECT status, code, reason FROM console_webhook_deliveries WHERE delivery_id = ?',
  ).get(backend.queued[0].id);
  assert.deepEqual({ ...row }, {
    status: 'failed',
    code: null,
    reason: 'response-too-large',
  });
});
