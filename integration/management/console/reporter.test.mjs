import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { chmod, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import {
  ConsoleTelemetryError,
  readProtectedReportConfig,
  sendConsoleTelemetry,
} from './reporter.mjs';

const REPORTER_PATH = fileURLToPath(new URL('./reporter.mjs', import.meta.url));
const TARGET_PATH = '/api/management/console/telemetry';
const SOURCE_PATH = '/api/management/reports';
const CERT = '-----BEGIN CERTIFICATE-----\nMIIB\n-----END CERTIFICATE-----';
const KEY = '-----BEGIN PRIVATE KEY-----\nMIIE\n-----END PRIVATE KEY-----';
const CA = '-----BEGIN CERTIFICATE-----\nCA\n-----END CERTIFICATE-----';
const PERMISSIONS = {
  desktop: true,
  virtualDisplay: false,
  window: true,
  terminal: false,
  fileTransfer: true,
  privacy: false,
  requireOtp: true,
};

function respond(callback, {
  statusCode = 200,
  headers = {},
  body = '',
  chunks = null,
  complete = true,
} = {}) {
  const res = new EventEmitter();
  res.statusCode = statusCode;
  res.headers = headers;
  res.complete = complete;
  res.destroyed = false;
  res.destroy = () => {
    res.destroyed = true;
  };
  callback(res);
  const payload = chunks ?? (body === '' ? [] : [Buffer.from(body)]);
  queueMicrotask(() => {
    for (const chunk of payload) {
      if (res.destroyed) return;
      res.emit('data', chunk);
    }
    if (!res.destroyed) res.emit('end');
  });
}

function createTransport(handler) {
  const requests = [];
  function request(requestOptions, callback) {
    const req = new EventEmitter();
    req.destroyed = false;
    req.destroy = () => {
      req.destroyed = true;
    };
    req.end = body => {
      const record = { options: requestOptions, body };
      requests.push(record);
      queueMicrotask(() => {
        handler({
          req,
          callback,
          body,
          record,
          respond: responseOptions => respond(callback, responseOptions),
        });
      });
    };
    return req;
  }
  return { request, requests };
}

function baseConfig(overrides = {}) {
  return {
    endpoint: 'https://127.0.0.1:8443',
    id: 'device_1',
    generation: 2,
    ca: CA,
    cert: CERT,
    key: KEY,
    diskPath: '/tmp',
    timeoutMs: 500,
    ...overrides,
  };
}

function fixedStatfs() {
  const calls = [];
  const fn = async (diskPath, options) => {
    calls.push({ diskPath, options });
    return { bsize: 4096n, blocks: 100n, bfree: 25n, bavail: 20n };
  };
  return { fn, calls };
}

async function expectError(promise, code, status) {
  await assert.rejects(promise, error => {
    assert.ok(error instanceof ConsoleTelemetryError);
    assert.equal(error.code, code);
    if (status !== undefined) assert.equal(error.status, status);
    return true;
  });
}

test('sends exact ingest body after verified acceptance', async () => {
  const observedAt = Date.now();
  const statfs = fixedStatfs();
  const { request, requests } = createTransport(({ respond }) => {
    respond({ body: JSON.stringify({ version: 4, permissions: null }) });
  });
  const reply = await sendConsoleTelemetry(baseConfig(), {
    sequence: 7,
    observedAt,
    route: 'relay',
    rttMs: 42,
    pairing: 'paired',
    auth: 'verified',
    error: 'disk-low',
    appliedVersion: 3,
  }, { request, statfs: statfs.fn });

  assert.deepEqual(reply, { version: 4, permissions: null });
  assert.deepEqual(statfs.calls, [{ diskPath: '/tmp', options: { bigint: true } }]);
  assert.equal(requests.length, 1);
  const { options, body } = requests[0];
  assert.equal(options.protocol, 'https:');
  assert.equal(options.hostname, '127.0.0.1');
  assert.equal(options.port, 8443);
  assert.equal(options.path, TARGET_PATH);
  assert.equal(options.method, 'POST');
  assert.equal(options.agent, false);
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.minVersion, 'TLSv1.2');
  assert.equal(options.ca, CA);
  assert.equal(options.cert, CERT);
  assert.equal(options.key, KEY);
  assert.equal(Object.hasOwn(options, 'servername'), false);
  assert.equal(options.headers.accept, 'application/json');
  assert.equal(options.headers['content-type'], 'application/json');
  assert.equal(options.headers.connection, 'close');
  assert.equal(options.headers['content-length'], Buffer.byteLength(body));

  const payload = JSON.parse(body);
  assert.deepEqual(Object.keys(payload), [
    'id', 'generation', 'sequence', 'observedAt', 'disk', 'route', 'rttMs', 'pairing', 'auth',
    'error', 'appliedVersion',
  ]);
  assert.deepEqual(payload, {
    id: 'device_1',
    generation: 2,
    sequence: 7,
    observedAt,
    disk: { totalBytes: 409600, freeBytes: 102400 },
    route: 'relay',
    rttMs: 42,
    pairing: 'paired',
    auth: 'verified',
    error: 'disk-low',
    appliedVersion: 3,
  });
});

test('accepts canonical reports source endpoint and posts to console telemetry target', async () => {
  const { request, requests } = createTransport(({ respond }) => {
    respond({ body: JSON.stringify({ version: 2, permissions: null }) });
  });
  const reply = await sendConsoleTelemetry(
    baseConfig({ endpoint: `https://127.0.0.1:9444${SOURCE_PATH}` }),
    { sequence: 1, observedAt: Date.now() },
    { request },
  );
  assert.deepEqual(reply, { version: 2, permissions: null });
  assert.equal(requests.length, 1);
  const { options, body } = requests[0];
  assert.equal(options.protocol, 'https:');
  assert.equal(options.hostname, '127.0.0.1');
  assert.equal(options.port, 9444);
  assert.equal(options.path, TARGET_PATH);
  assert.equal(options.method, 'POST');
  assert.equal(options.rejectUnauthorized, true);
  assert.equal(options.cert, CERT);
  assert.equal(options.key, KEY);
  assert.equal(options.ca, CA);
  assert.equal(JSON.parse(body).sequence, 1);
});

test('reads protected report config from canonical setup file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'console-reporter-config-'));
  try {
    const configPath = path.join(dir, 'report.json');
    const config = {
      id: 'pc1',
      generation: 1,
      endpoint: `https://127.0.0.1:9444${SOURCE_PATH}`,
      ca: path.join(dir, 'ca.pem'),
      cert: path.join(dir, 'cert.pem'),
      key: path.join(dir, 'key.pem'),
      state: path.join(dir, 'state.json'),
    };
    await writeFile(configPath, JSON.stringify(config));
    await chmod(configPath, 0o600);
    assert.deepEqual(await readProtectedReportConfig(configPath), config);

    await chmod(configPath, 0o644);
    await expectError(readProtectedReportConfig(configPath), 'invalid-config');
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('samples local disk and sends null for unavailable telemetry', async () => {
  const { request, requests } = createTransport(({ respond }) => {
    respond({ body: JSON.stringify({ version: 0, permissions: PERMISSIONS }) });
  });
  const reply = await sendConsoleTelemetry(baseConfig({ diskPath: tmpdir(), generation: 1, id: 'dev-2' }), {
    sequence: 0,
    observedAt: Date.now(),
  }, { request });

  assert.equal(reply.version, 0);
  assert.deepEqual(reply.permissions, PERMISSIONS);
  const payload = JSON.parse(requests[0].body);
  assert.equal(Number.isSafeInteger(payload.disk.totalBytes), true);
  assert.equal(payload.disk.totalBytes > 0, true);
  assert.equal(Number.isSafeInteger(payload.disk.freeBytes), true);
  assert.equal(payload.disk.freeBytes >= 0 && payload.disk.freeBytes <= payload.disk.totalBytes, true);
  for (const key of ['route', 'rttMs', 'pairing', 'auth', 'error', 'appliedVersion']) {
    assert.equal(payload[key], null);
  }
});

test('rejects invalid sequence, telemetry fields, and config before sending', async () => {
  const { request, requests } = createTransport(({ respond }) => {
    respond({ body: '{"version":0,"permissions":null}' });
  });
  const config = baseConfig();
  const now = Date.now();
  const badObservations = [
    { sequence: -1, observedAt: now },
    { sequence: 2_147_483_648, observedAt: now },
    { sequence: 0, observedAt: 0 },
    { sequence: 0, observedAt: now - 8 * 24 * 60 * 60 * 1000 },
    { sequence: 0, observedAt: now + 10 * 60 * 1000 },
    { sequence: 0, observedAt: now, note: 'user content' },
    { sequence: 0, observedAt: now, route: 'mesh' },
    { sequence: 0, observedAt: now, rttMs: 600_001 },
    { sequence: 0, observedAt: now, pairing: 'connected' },
    { sequence: 0, observedAt: now, auth: 'ok' },
    { sequence: 0, observedAt: now, error: 'other' },
    { sequence: 0, observedAt: now, appliedVersion: -1 },
  ];
  for (const observation of badObservations) {
    await expectError(sendConsoleTelemetry(config, observation, { request }), 'invalid-telemetry');
  }
  const badConfigs = [
    { endpoint: 'http://127.0.0.1:8443' },
    { endpoint: 'https://127.0.0.1:8443/other' },
    { endpoint: 'https://user:pass@127.0.0.1:8443' },
    { endpoint: 'https://user@127.0.0.1:8443/api/management/reports' },
    { endpoint: `https://127.0.0.1:8443${SOURCE_PATH}?a=1` },
    { endpoint: `https://127.0.0.1:8443${SOURCE_PATH}#frag` },
    { endpoint: `${SOURCE_PATH.replace(/^\//, 'https://127.0.0.1:8443/')}/extra` },
    { endpoint: `https://127.0.0.1:8443${SOURCE_PATH}/../other` },
    { endpoint: `https://127.0.0.1:8443${SOURCE_PATH}/..` },
    { endpoint: `https://127.0.0.1:8443${SOURCE_PATH}/` },
    { id: 'bad id' },
    { generation: 0 },
    { generation: '2' },
    { timeoutMs: 0 },
    { timeoutMs: 30_001 },
  ];
  for (const overrides of badConfigs) {
    await expectError(
      sendConsoleTelemetry(baseConfig(overrides), { sequence: 0, observedAt: Date.now() }, { request }),
      'invalid-config',
    );
  }
  assert.equal(requests.length, 0);
});

test('handles redirects, malformed replies, bounds, and connection errors', async () => {
  const redirect = createTransport(({ respond }) => {
    respond({ statusCode: 302, headers: { location: 'https://elsewhere.invalid/' } });
  });
  await expectError(
    sendConsoleTelemetry(baseConfig(), { sequence: 0, observedAt: Date.now() }, { request: redirect.request }),
    'redirect',
    302,
  );
  assert.equal(redirect.requests.length, 1);

  const conflict = createTransport(({ respond }) => {
    respond({ statusCode: 409, body: '{"version":0,"permissions":null}' });
  });
  await expectError(
    sendConsoleTelemetry(baseConfig(), { sequence: 0, observedAt: Date.now() }, { request: conflict.request }),
    'http-status',
    409,
  );

  const malformed = createTransport(({ respond }) => {
    respond({ body: '{"version":0}' });
  });
  await expectError(
    sendConsoleTelemetry(baseConfig(), { sequence: 0, observedAt: Date.now() }, { request: malformed.request }),
    'invalid-response',
  );

  const oversized = createTransport(({ respond }) => {
    respond({ chunks: [Buffer.alloc(1024 * 1024, 'x')] });
  });
  await expectError(
    sendConsoleTelemetry(baseConfig(), { sequence: 0, observedAt: Date.now() }, { request: oversized.request }),
    'response-too-large',
  );

  const failed = createTransport(({ req }) => {
    req.emit('error', new Error('secret /private/path.pem'));
  });
  await assert.rejects(
    sendConsoleTelemetry(baseConfig(), { sequence: 0, observedAt: Date.now() }, { request: failed.request }),
    error => {
      assert.equal(error.code, 'request-failed');
      assert.equal(error.message, 'request-failed');
      assert.equal(error.message.includes('/private'), false);
      return true;
    },
  );
});

test('times out promptly and destroys the request', async () => {
  let seen;
  const { request } = createTransport(({ req }) => {
    seen = req;
  });
  await expectError(
    sendConsoleTelemetry(baseConfig({ timeoutMs: 20 }), { sequence: 0, observedAt: Date.now() }, { request }),
    'timeout',
  );
  assert.ok(seen);
  assert.equal(seen.destroyed, true);
});

test('loads TLS files securely and requires a private key file', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'console-reporter-tls-'));
  try {
    const certPath = path.join(dir, 'cert.pem');
    const keyPath = path.join(dir, 'key.pem');
    const caPath = path.join(dir, 'ca.pem');
    await writeFile(certPath, CERT);
    await writeFile(keyPath, KEY);
    await writeFile(caPath, CA);
    await chmod(certPath, 0o644);
    await chmod(keyPath, 0o644);
    await chmod(caPath, 0o644);
    const config = baseConfig({ cert: certPath, key: keyPath, ca: caPath });

    let transport = createTransport(({ respond }) => {
      respond({ body: '{"version":0,"permissions":null}' });
    });
    await expectError(
      sendConsoleTelemetry(config, { sequence: 0, observedAt: Date.now() }, { request: transport.request }),
      'invalid-tls',
    );
    assert.equal(transport.requests.length, 0);

    await chmod(keyPath, 0o600);
    transport = createTransport(({ respond }) => {
      respond({ body: '{"version":0,"permissions":null}' });
    });
    const reply = await sendConsoleTelemetry(
      config,
      { sequence: 0, observedAt: Date.now() },
      { request: transport.request },
    );
    assert.equal(reply.version, 0);
    assert.equal(transport.requests.length, 1);
    assert.equal(transport.requests[0].options.cert, CERT);
    assert.equal(transport.requests[0].options.key, KEY);
    assert.equal(transport.requests[0].options.ca, CA);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test('CLI accepts only protected regular report config files and leaks no paths', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'console-reporter-cli-'));
  try {
    const configPath = path.join(dir, 'report.json');
    await writeFile(configPath, JSON.stringify(baseConfig({
      diskPath: '/',
      timeoutMs: 20,
    })));
    await chmod(configPath, 0o644);
    let result = spawnSync(process.execPath, [REPORTER_PATH, configPath, '0'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid-config/);
    assert.equal(result.stderr.includes(dir), false);
    assert.equal(result.stderr.includes('report.json'), false);
    assert.equal(result.stdout, '');

    await chmod(configPath, 0o600);
    const linkPath = path.join(dir, 'report-link.json');
    await symlink(configPath, linkPath);
    result = spawnSync(process.execPath, [REPORTER_PATH, linkPath, '0'], {
      encoding: 'utf8',
      timeout: 10_000,
    });
    assert.notEqual(result.status, 0);
    assert.match(result.stderr, /invalid-config/);
    assert.equal(result.stderr.includes(dir), false);
    assert.equal(result.stderr.includes('report-link.json'), false);
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});
