import assert from 'node:assert/strict';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { PassThrough } from 'node:stream';
import { rootCertificates } from 'node:tls';
import { test } from 'node:test';
import { parseArgs, runCli, runReporter } from '../report.mjs';
import { receiveConsolePolicy } from './policy-receiver.mjs';

const endpoint = 'https://127.0.0.1:9444/api/management/reports';
const policyEndpoint = 'https://127.0.0.1:9444/api/management/console/policy';
const deliveryId = '123e4567-e89b-42d3-a456-426614174000';
const tls = {
  ca: Buffer.from('fixture-ca'),
  cert: Buffer.from('fixture-cert'),
  key: Buffer.from('fixture-key'),
};
const binding = { id: 'pc1', generation: 1, sequence: 7 };

function pullBody(overrides = {}) {
  return JSON.stringify({
    deliveryId,
    revision: 3,
    policies: [{ id: 'policy-1', module: 'terminal', action: 'allow', mode: 'recommend', version: 2 }],
    issuedAt: 1000,
    expiresAt: 301000,
    receipt: null,
    ...overrides,
  });
}

function receiptResponse(overrides = {}) {
  return JSON.stringify({
    deliveryId,
    revision: 3,
    outcome: 'received',
    recordedAt: 1500,
    ...overrides,
  });
}

function mockTransport(responder) {
  const calls = [];
  const requestImpl = (target, options, respond) => {
    const req = new PassThrough();
    req.end = (body) => {
      const index = calls.length;
      calls.push({ target, options, body });
      const next = responder(index, body);
      if (next instanceof Error) {
        queueMicrotask(() => req.emit('error', next));
        return;
      }
      const headers = next.headers ?? { 'content-type': 'application/json' };
      const res = Object.assign(new PassThrough(), {
        statusCode: next.status ?? 200,
        complete: false,
        aborted: false,
        headers,
        headersDistinct: Object.fromEntries(Object.entries(headers).map(([key, value]) => [key, [value]])),
        rawHeaders: Object.entries(headers).flatMap(([key, value]) => [key, value]),
      });
      respond(res);
      if (next.close) {
        res.destroy();
        return;
      }
      if (!res.destroyed) {
        res.complete = true;
        res.end(next.body ?? '');
      }
    };
    return req;
  };
  return { calls, requestImpl };
}

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-policy-report-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const cert = join(dir, 'cert.pem');
  await writeFile(cert, rootCertificates[0], { mode: 0o600 });
  return {
    endpoint, ca: cert, cert, key: cert, state: join(dir, 'state.json'), id: 'pc1', generation: 1,
  };
}

test('pulls and acknowledges only received policies with the report sequence', async () => {
  const { calls, requestImpl } = mockTransport((index) =>
    index === 0
      ? { body: pullBody() }
      : { body: receiptResponse() });
  await receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, requestImpl);
  assert.equal(calls.length, 2);
  for (const call of calls) {
    assert.equal(call.target.href, policyEndpoint);
    assert.equal(call.options.method, 'POST');
    assert.equal(call.options.agent, false);
    assert.equal(call.options.rejectUnauthorized, true);
    assert.equal(call.options.ca, tls.ca);
    assert.equal(call.options.cert, tls.cert);
    assert.equal(call.options.key, tls.key);
    assert.equal(call.options.headers['Content-Type'], 'application/json');
    assert.equal(call.options.headers['Content-Length'], Buffer.byteLength(call.body));
  }
  assert.deepEqual(JSON.parse(calls[0].body), { action: 'pull', id: 'pc1', generation: 1, sequence: 7 });
  assert.deepEqual(JSON.parse(calls[1].body), {
    action: 'receipt',
    id: 'pc1',
    generation: 1,
    sequence: 7,
    deliveryId,
    revision: 3,
    outcome: 'received',
    observations: [],
  });
});

test('rejects invalid pull responses before sending any receipt', async () => {
  const invalid = [
    pullBody({ extra: true }),
    pullBody({ deliveryId: 'not-a-uuid' }),
    pullBody({ revision: 0 }),
    pullBody({ revision: '3' }),
    pullBody({ issuedAt: 1000, expiresAt: 301001 }),
    pullBody({ issuedAt: 1000, expiresAt: 1000 }),
    pullBody({ receipt: 'accepted' }),
    pullBody({ policies: [{ id: 'policy-1', module: 'media.mic', action: 'allow', mode: 'recommend', version: 2 }] }),
    pullBody({ policies: [
      { id: 'policy-1', module: 'terminal', action: 'allow', mode: 'recommend', version: 2 },
      { id: 'policy-1', module: 'clipboard.text-image', action: 'deny', mode: 'enforce', version: 1 },
    ] }),
    pullBody({ policies: [{ id: 'policy-1', module: 'terminal', action: 'allow', mode: 'recommend', version: 0 }] }),
    pullBody({ policies: [{ id: 'policy-1', module: 'terminal', action: 'maybe', mode: 'recommend', version: 1 }] }),
    pullBody({ policies: [{ id: 'policy-1', module: 'terminal', action: 'allow', mode: 'audit', version: 1 }] }),
    pullBody({ policies: [{ id: 'policy-1', module: 'terminal', action: 'allow', mode: 'recommend', version: 1, title: 'x' }] }),
  ];
  for (const body of invalid) {
    const { calls, requestImpl } = mockTransport(() => ({ body }));
    await assert.rejects(
      receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, requestImpl),
      /Invalid console policy response/,
    );
    assert.equal(calls.length, 1);
  }
});

test('rejects invalid receipt responses and non-UTF-8, oversized, closed, redirected or aborted exchanges', async () => {
  for (const body of [
    receiptResponse({ deliveryId: '123e4567-e89b-42d3-a456-426614174001' }),
    receiptResponse({ revision: 4 }),
    receiptResponse({ outcome: 'applied' }),
    receiptResponse({ recordedAt: -1 }),
    receiptResponse({ extra: true }),
  ]) {
    const { calls, requestImpl } = mockTransport((index) =>
      index === 0 ? { body: pullBody() } : { body });
    await assert.rejects(
      receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, requestImpl),
      /Invalid console policy response/,
    );
    assert.equal(calls.length, 2);
  }
  const invalidResponses = [
    { body: pullBody(), status: 302 },
    { body: pullBody(), headers: { 'content-type': 'text/plain' } },
    { body: Buffer.from([0xc0, 0xaf]) },
    { body: Buffer.alloc(64 * 1024 + 1, 0x20) },
    { body: pullBody(), close: true },
  ];
  for (const response of invalidResponses) {
    const { requestImpl } = mockTransport(() => response);
    await assert.rejects(
      receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, requestImpl),
    );
  }
  for (const badUrl of [
    'https://localhost:9444/api/management/reports',
    'https://127.0.0.1:9444/api/management/other',
  ]) {
    const { calls, requestImpl } = mockTransport(() => ({ body: pullBody() }));
    await assert.rejects(
      receiveConsolePolicy(badUrl, tls, binding, new AbortController().signal, requestImpl),
      /Invalid console policy configuration/,
    );
    assert.equal(calls.length, 0);
  }
  const missingTls = mockTransport(() => ({ body: pullBody() }));
  await assert.rejects(
    receiveConsolePolicy(endpoint, { ...tls, key: Buffer.alloc(0) }, binding, new AbortController().signal,
      missingTls.requestImpl),
    /Invalid console policy configuration/,
  );
  assert.equal(missingTls.calls.length, 0);
  const preAborted = mockTransport(() => ({ body: pullBody() }));
  await assert.rejects(
    receiveConsolePolicy(endpoint, tls, binding, AbortSignal.abort(), preAborted.requestImpl),
    { name: 'AbortError' },
  );
  assert.equal(preAborted.calls.length, 0);
  const controller = new AbortController();
  let requests = 0;
  const pending = () => {
    const req = new PassThrough();
    req.end = () => {
      requests += 1;
      queueMicrotask(() => controller.abort());
    };
    return req;
  };
  await assert.rejects(receiveConsolePolicy(endpoint, tls, binding, controller.signal, pending),
    { name: 'AbortError' });
  assert.equal(requests, 1);
});

test('acknowledgement time uses the parsed delivery window boundaries without a caller clock', async () => {
  const windowed = () => pullBody({ issuedAt: 5000, expiresAt: 65000 });
  for (const recordedAt of [5000, 64999]) {
    const { calls, requestImpl } = mockTransport((index) =>
      index === 0 ? { body: windowed() } : { body: receiptResponse({ recordedAt }) });
    await receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, requestImpl);
    assert.equal(calls.length, 2);
  }
  for (const recordedAt of [4999, 65000, 1500, 301000]) {
    const { calls, requestImpl } = mockTransport((index) =>
      index === 0 ? { body: windowed() } : { body: receiptResponse({ recordedAt }) });
    await assert.rejects(
      receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, requestImpl),
      /Invalid console policy response/,
    );
    assert.equal(calls.length, 2);
  }
  const future = mockTransport((index) => index === 0
    ? { body: pullBody({ issuedAt: 4_000_000_000_000, expiresAt: 4_000_000_200_000 }) }
    : { body: receiptResponse({ recordedAt: 4_000_000_000_000 }) });
  await receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, future.requestImpl);
  assert.equal(future.calls.length, 2);
});

test('lost acknowledgement resumes from the next pull without a duplicate receipt', async () => {
  const lost = mockTransport((index) =>
    index === 0 ? { body: pullBody() } : new Error('lost'));
  await assert.rejects(
    receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, lost.requestImpl),
    /Console policy exchange unavailable/,
  );
  assert.equal(lost.calls.length, 2);

  for (const receipt of ['received', 'applied', 'rejected']) {
    const resumed = mockTransport(() => ({ body: pullBody({ receipt }) }));
    await receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, resumed.requestImpl);
    assert.equal(resumed.calls.length, 1);
    assert.equal(JSON.parse(resumed.calls[0].body).action, 'pull');
  }

  const invalidAck = mockTransport((index) =>
    index === 0 ? { body: pullBody() } : { body: receiptResponse({ outcome: 'applied' }) });
  await assert.rejects(
    receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, invalidAck.requestImpl),
    /Invalid console policy response/,
  );
  assert.equal(invalidAck.calls.length, 2);

  const recovered = mockTransport(() => ({ body: pullBody({ receipt: 'received' }) }));
  await receiveConsolePolicy(endpoint, tls, binding, new AbortController().signal, recovered.requestImpl);
  assert.equal(recovered.calls.length, 1);
});

test('console policy is opt-in, validated, and never exchanged after a failed report', async (t) => {
  for (const consolePolicy of [null, 'true', 1, undefined, {}]) {
    const config = await fixture(t);
    await assert.rejects(runReporter({ ...config, consolePolicy }, {
      once: true, init: true, send: assert.fail, receivePolicy: assert.fail,
    }), /Invalid reporter configuration/);
  }
  const config = await fixture(t);
  let policyCalls = 0;
  const receivePolicy = () => { policyCalls += 1; };
  await assert.rejects(runReporter({ ...config, consolePolicy: true }, {
    once: true, init: true,
    send: async () => { throw new Error('report failed'); },
    receivePolicy,
    onError: (error) => { throw error; },
  }), /report failed/);
  assert.equal(policyCalls, 0);
  await runReporter(config, {
    once: true, send: async () => {}, receivePolicy,
  });
  assert.equal(policyCalls, 0);
});

test('accepted reports exchange policy with the trusted TLS config and isolate failures', async (t) => {
  const config = await fixture(t);
  const policyCalls = [];
  await runReporter({ ...config, consolePolicy: true }, {
    once: true, init: true,
    send: async (_url, _tls, body) => assert.equal(body.sequence, 1),
    receivePolicy: async (url, receivedTls, ranBinding, signal) => {
      policyCalls.push({ url: url.href, tls: receivedTls, binding: ranBinding, signal });
    },
  });
  assert.equal(policyCalls.length, 1);
  assert.equal(policyCalls[0].url, endpoint);
  assert.equal(policyCalls[0].tls.ca.toString(), rootCertificates[0]);
  assert.deepEqual(policyCalls[0].binding, { id: 'pc1', generation: 1, sequence: 1 });
  assert.ok(policyCalls[0].signal instanceof AbortSignal);

  const failed = await fixture(t);
  let sends = 0;
  const errors = [];
  await runReporter({ ...failed, consolePolicy: true }, {
    once: true, init: true,
    send: async () => { sends += 1; },
    receivePolicy: async () => { throw new Error('private detail'); },
    onError: (error) => errors.push(error),
  });
  assert.equal(sends, 1);
  assert.deepEqual(errors.map((error) => error.message), ['Console policy exchange failed']);
});

test('foreground policy failures stay isolated and use each accepted report sequence', async (t) => {
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const controller = new AbortController();
  const reports = [];
  const policies = [];
  const errors = [];
  await runReporter({ ...config, consolePolicy: true }, {
    signal: controller.signal,
    wait: async () => {},
    onError: (error) => errors.push(error),
    send: async (_url, _tls, body) => { reports.push(body.sequence); },
    receivePolicy: async (_url, _tls, ranBinding) => {
      policies.push(ranBinding.sequence);
      if (policies.length === 1) throw new Error('temporary failure');
      controller.abort();
    },
  });
  assert.deepEqual(reports, [2, 3]);
  assert.deepEqual(policies, [2, 3]);
  assert.deepEqual(errors.map((error) => error.message), ['Console policy exchange failed']);
});

const watchOperationId = '12345678-abcd-4abc-8abc-123456789001';

function createWatchStubs({ idle = false } = {}) {
  let idleMode = idle;
  let current;
  const leases = [];
  const journalEvents = [];
  const journalRecords = [];
  let journalCloses = 0;
  const lease = async (url, receivedTls, body, signal) => {
    leases.push({ url, receivedTls, body, signal });
    if (body.action === 'claim') {
      if (idleMode) return { state: 'idle' };
      current = {
        operationId: watchOperationId,
        attempt: 1,
        expiresAt: new Date(Date.now() + 30_000).toISOString(),
      };
      return { state: 'leased', ...current };
    }
    return {
      state: 'started',
      operationId: current.operationId,
      attempt: current.attempt,
      expiresAt: current.expiresAt,
    };
  };
  const journal = async (_state, record) => {
    journalRecords.push(record);
    return {
      append: async (event) => { journalEvents.push(event); },
      close: async () => { journalCloses += 1; },
    };
  };
  return {
    leases, journalEvents, journalRecords, lease, journal,
    get journalCloses() { return journalCloses; },
    setIdle(value) { idleMode = value; },
  };
}

const posixOnly = process.platform === 'win32' || !process.getuid;

test('watch-once accepted report exchanges policy once and preserves durable sequence and idle behavior', { skip: posixOnly }, async (t) => {
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const stubs = createWatchStubs();
  const controller = new AbortController();
  const sends = [];
  const policies = [];
  const errors = [];
  const options = {
    once: true, watchOnce: true, signal: controller.signal,
    lease: stubs.lease, journal: stubs.journal,
    onError: (error) => errors.push(error),
    send: async (_url, _tls, body, signal) => { sends.push({ body, signal }); },
    receivePolicy: async (url, receivedTls, ranBinding, signal) => {
      policies.push({ url, receivedTls, ranBinding, signal });
    },
  };
  const result = await runReporter({ ...config, consolePolicy: true }, options);
  assert.deepEqual(result, { state: 'accepted' });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].body.sequence, 2);
  assert.deepEqual(stubs.leases.map((call) => call.body.action), ['claim', 'start']);
  assert.equal(stubs.leases[0].body.id, 'pc1');
  assert.equal(stubs.leases[0].body.generation, 1);
  assert.equal(stubs.leases[0].body.sequence, 2);
  assert.match(stubs.leases[0].body.requestId, /^[0-9a-f-]{36}$/);
  assert.equal(stubs.leases[1].body.operationId, watchOperationId);
  assert.equal(stubs.leases[1].body.attempt, 1);
  assert.equal(stubs.leases[1].body.requestId, stubs.leases[0].body.requestId);
  assert.equal(stubs.leases[1].body.sequence, 2);
  assert.deepEqual(stubs.journalEvents, ['sending', 'accepted']);
  assert.equal(stubs.journalCloses, 1);
  assert.equal(stubs.journalRecords.length, 1);
  assert.equal(stubs.journalRecords[0].id, 'pc1');
  assert.equal(stubs.journalRecords[0].generation, 1);
  assert.equal(stubs.journalRecords[0].sequence, 2);
  assert.equal(stubs.journalRecords[0].requestId, stubs.leases[0].body.requestId);
  assert.equal(stubs.journalRecords[0].operationId, watchOperationId);
  assert.equal(stubs.journalRecords[0].attempt, 1);
  assert.match(stubs.journalRecords[0].expiresAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/);
  assert.equal(policies.length, 1);
  assert.equal(policies[0].url.href, endpoint);
  assert.equal(policies[0].receivedTls.ca.toString(), rootCertificates[0]);
  assert.equal(policies[0].receivedTls.cert.toString(), rootCertificates[0]);
  assert.equal(policies[0].receivedTls.key.toString(), rootCertificates[0]);
  assert.deepEqual(policies[0].ranBinding, { id: 'pc1', generation: 1, sequence: 2 });
  assert.equal(policies[0].signal, controller.signal);
  assert.deepEqual(errors, []);

  stubs.setIdle(true);
  const idleResult = await runReporter({ ...config, consolePolicy: true }, {
    ...options,
    send: async () => { sends.push('unexpected'); },
    receivePolicy: async () => { policies.push('unexpected'); },
  });
  assert.deepEqual(idleResult, { state: 'idle' });
  assert.equal(sends.length, 1);
  assert.equal(policies.length, 1);
  assert.equal(stubs.leases.at(-1).body.action, 'claim');
  assert.equal(stubs.leases.at(-1).body.sequence, 3);
  assert.equal(stubs.journalCloses, 1);
  assert.deepEqual(errors, []);
});

test('watch-once idle lease sends nothing and skips policy exchange', { skip: posixOnly }, async (t) => {
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const stubs = createWatchStubs({ idle: true });
  await runReporter({ ...config, consolePolicy: true }, {
    once: true, watchOnce: true,
    lease: stubs.lease,
    journal: async () => assert.fail('journal opened for idle lease'),
    send: async () => assert.fail('report sent for idle lease'),
    receivePolicy: async () => assert.fail('policy exchanged for idle lease'),
    onError: (error) => assert.fail(error),
  });
  assert.equal(stubs.leases.length, 1);
  assert.equal(stubs.leases[0].body.action, 'claim');
  assert.equal(stubs.leases[0].body.sequence, 2);
  assert.deepEqual(stubs.journalEvents, []);
  assert.equal(stubs.journalCloses, 0);
});

test('watch-once policy failure keeps accepted outcome without retry and reports only a sanitized error', { skip: posixOnly }, async (t) => {
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const stubs = createWatchStubs();
  const sends = [];
  const errors = [];
  let policyCalls = 0;
  const options = {
    once: true, watchOnce: true,
    lease: stubs.lease, journal: stubs.journal,
    onError: (error) => errors.push(error),
    send: async (_url, _tls, body) => { sends.push(body); },
    receivePolicy: async () => {
      policyCalls += 1;
      throw new Error('private raw policy detail');
    },
  };
  const result = await runReporter({ ...config, consolePolicy: true }, options);
  assert.deepEqual(result, { state: 'accepted' });
  assert.equal(sends.length, 1);
  assert.equal(sends[0].sequence, 2);
  assert.equal(policyCalls, 1);
  assert.equal(stubs.leases[0].body.sequence, 2);
  assert.equal(stubs.journalRecords.length, 1);
  assert.equal(stubs.journalRecords[0].sequence, 2);
  assert.equal(stubs.journalRecords[0].operationId, watchOperationId);
  assert.deepEqual(stubs.journalEvents, ['sending', 'accepted']);
  assert.equal(stubs.journalCloses, 1);
  assert.deepEqual(errors.map((error) => error.message), ['Console policy exchange failed']);
  assert.ok(errors.every((error) => !error.message.includes('private raw policy detail')));

  stubs.setIdle(true);
  await runReporter({ ...config, consolePolicy: true }, {
    ...options,
    send: async () => { sends.push('unexpected'); },
    receivePolicy: async () => { policyCalls += 1; },
  });
  assert.equal(sends.length, 1);
  assert.equal(policyCalls, 1);
  assert.equal(stubs.leases.at(-1).body.sequence, 3);
  assert.equal(errors.length, 1);
});

test('CLI keeps watch-once accepted exit 0 on policy warning and standalone once exits nonzero', { skip: posixOnly }, async (t) => {
  assert.deepEqual(parseArgs(['config.json', '--watch-once']), {
    config: 'config.json', once: true, init: false, watchOnce: true,
  });
  const config = await fixture(t);
  await runReporter(config, { once: true, init: true, send: async () => {} });
  const stubs = createWatchStubs();
  const watchOutputs = [];
  const watchErrors = [];
  const watchExitCodes = [];
  await runCli(['config.json', '--watch-once'], {
    readConfig: async () => ({ ...config, consolePolicy: true }),
    reporterOptions: {
      lease: stubs.lease,
      journal: stubs.journal,
      send: async () => {},
      receivePolicy: async () => { throw new Error('private raw policy detail'); },
    },
    log: (line) => watchOutputs.push(line),
    errorLog: (line) => watchErrors.push(line),
    setExitCode: (code) => watchExitCodes.push(code),
  });
  assert.deepEqual(JSON.parse(watchOutputs[0]), { state: 'accepted' });
  assert.equal(watchOutputs.length, 1);
  assert.deepEqual(watchExitCodes, []);
  assert.deepEqual(watchErrors, ['보고는 수락되었으나 콘솔 정책 확인에 실패했습니다.']);
  assert.ok(watchErrors.every((line) => !line.includes('private raw policy detail')));

  const onceConfig = await fixture(t);
  const onceErrors = [];
  const onceExitCodes = [];
  await runCli(['config.json', '--once', '--init'], {
    readConfig: async () => ({ ...onceConfig, consolePolicy: true }),
    reporterOptions: {
      send: async () => {},
      receivePolicy: async () => { throw new Error('private raw policy detail'); },
    },
    log: (line) => assert.fail(`unexpected standalone output: ${line}`),
    errorLog: (line) => onceErrors.push(line),
    setExitCode: (code) => onceExitCodes.push(code),
  });
  assert.deepEqual(onceExitCodes, [1]);
  assert.deepEqual(onceErrors, ['보고는 수락되었으나 콘솔 정책 확인에 실패했습니다.']);
});
