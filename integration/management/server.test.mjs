import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { X509Certificate } from 'node:crypto';
import { once } from 'node:events';
import { chmod, mkdir, mkdtemp, readFile, rm, symlink, writeFile } from 'node:fs/promises';
import { request } from 'node:https';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createRegistry } from './registry.mjs';
import { startServer } from './server.mjs';
import { readConfig, validateConfig } from './server/config.mjs';
import { BODY_LIMIT, reportBody, RequestError } from './server/http.mjs';

const API = '/api/management';

function fixture(dir, browserPort = 9443, reportPort = 9444) {
  const issuer = 'https://localhost:9445';
  return {
    origin: `https://console.localhost:${browserPort}`,
    reportPort,
    tls: { cert: join(dir, 'server.pem'), key: join(dir, 'server.key'), deviceCa: join(dir, 'ca.pem') },
    db: join(dir, 'fleet.sqlite'),
    ui: join(dir, 'ui'),
    organization: { id: 'org', label: 'Organization' },
    oidc: { issuer, ca: join(dir, 'ca.pem'), clientId: 'console', clientSecret: 'fixture-secret' },
    sites: [{ id: 's1', label: 'Site 1' }],
    members: [{ issuer, subject: 'subject', id: 'm1', label: 'Member', role: 'viewer', sites: ['s1'] }],
    devices: [{ id: 'pc1', name: 'PC 1', site: 's1', fingerprint: 'a'.repeat(64), generation: 1 }],
  };
}

test('OIDC accepts explicit HTTPS providers and keeps exact identities and loopback hosts', () => {
  for (const issuer of ['https://login.example.org', 'https://Login.example.org:8443/realms/Org/',
    'https://localhost:9445/test']) {
    const config = fixture(tmpdir());
    config.oidc.issuer = config.members[0].issuer = issuer;
    config.members.push({ ...config.members[0], id: 'm2', subject: 'Subject' });
    assert.deepEqual(validateConfig(config), {
      browserPort: 9443, browserHost: 'console.localhost:9443', reportHost: '127.0.0.1:9444',
    });
    assert.equal(config.oidc.issuer, issuer);
    config.members[0].issuer += '/';
    assert.throws(() => validateConfig(config), /Invalid configuration: members/);
  }
});

test('OIDC rejects console aliases, credentials, query, fragment and malformed issuers', () => {
  for (const issuer of [
    'https://console.localhost', 'https://CONSOLE.localhost.:8443/org', 'https://console%2elocalhost',
    'https://user:pass@login.example.org', 'https://@login.example.org',
    'https://login.example.org/org?x', 'https://login.example.org/org#x',
    'https://login.example.org?', 'https://login.example.org#',
    'http://localhost', 'ftp://login.example.org', 'https:login.example.org', 'https:///org',
    'https://bad..host', 'https://host:0', 'https://host:99999', 'https://host:', 'https://host/a b',
    'https://host/%xx', 'https://host\\org', '', null,
  ]) {
    const config = fixture(tmpdir());
    config.oidc.issuer = config.members[0].issuer = issuer;
    assert.throws(() => validateConfig(config), /Invalid configuration: oidc\.issuer/, String(issuer));
  }
});

test('configuration rejects invalid ports, identities, permissions and references', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'rete-management-config-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const mutations = [
    config => { config.origin = 'https://localhost:9443'; },
    config => { config.origin += '/'; },
    config => { config.reportPort = 9443; },
    config => { config.reportPort = 65536; },
    config => { config.oidc.ca = 'relative.pem'; },
    config => { config.members[0].role = 'owner'; },
    config => { config.members[0].id = 'member/name'; },
    config => { config.members[0].issuer += '/'; },
    config => { config.members[0].sites = ['missing']; },
    config => { config.members.push({ ...config.members[0], id: 'm2' }); },
    config => { config.devices[0].site = 'missing'; },
    config => { config.devices[0].generation = 0; },
    config => { config.devices.push({ ...config.devices[0], id: 'pc2' }); },
  ];
  for (const mutate of mutations) {
    const config = fixture(dir);
    mutate(config);
    assert.throws(() => validateConfig(config), /Invalid configuration/);
  }
  const config = fixture(dir);
  const path = join(dir, 'config.json');
  await writeFile(path, JSON.stringify(config), { mode: 0o600 });
  assert.deepEqual(await readConfig(path), config);
  await chmod(path, 0o644);
  await assert.rejects(readConfig(path), /config file permissions/);
});

test('configuration accepts optional planned assets and rejects invalid or colliding IDs', () => {
  const config = fixture(tmpdir());
  const asset = { id: 'asset_1-A', site: 's1', name: 'PC 1' };
  for (const plannedAssets of [[], [asset, { ...asset, id: 'asset_1-B' }]]) {
    assert.deepEqual(validateConfig({ ...config, plannedAssets }), validateConfig(config));
  }
  for (const plannedAssets of [
    null, asset, [null], [{ id: asset.id, site: asset.site }], [{ ...asset, name: ' ' }],
    [{ ...asset, id: 'asset 1' }], [{ ...asset, id: 'asset\n' }], [{ ...asset, id: 'a'.repeat(65) }],
    [{ ...asset, site: 'S1' }], [{ ...asset, controlCode: 'pc1' }],
    [{ ...asset, id: 'pc1' }], [asset, { ...asset, name: '다른 이름' }],
  ]) {
    assert.throws(() => validateConfig({ ...config, plannedAssets }), /Invalid configuration: plannedAssets/);
  }
});

test('enrollment candidates require distinct planned IDs and lowercase SPKI digests only', () => {
  const config = fixture(tmpdir());
  config.plannedAssets = [
    { id: 'asset1', name: '설치 예정 1', site: 's1' },
    { id: 'asset2', name: '설치 예정 2', site: 's1' },
  ];
  const candidate = { id: 'asset1', spkiSha256: 'a'.repeat(64) };
  for (const enrollmentCandidates of [[], [candidate]]) {
    assert.deepEqual(validateConfig({ ...config, enrollmentCandidates }), validateConfig(config));
  }
  for (const enrollmentCandidates of [
    null, candidate, [null], [{ id: candidate.id }],
    [{ ...candidate, publicKey: 'fixture' }],
    [{ ...candidate, id: 'pc1' }], [{ ...candidate, id: 'unknown' }],
    [{ ...candidate, spkiSha256: 'A'.repeat(64) }], [{ ...candidate, spkiSha256: candidate.spkiSha256 + '\n' }],
    [candidate, { ...candidate, id: 'asset2' }],
    [candidate, { ...candidate, spkiSha256: 'b'.repeat(64) }],
  ]) {
    assert.throws(() => validateConfig({ ...config, enrollmentCandidates }), /Invalid configuration: enrollmentCandidates/);
  }
});

test('report body validation enforces the schema and caps chunked input', async () => {
  const report = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' };
  function parse(...chunks) {
    const input = Readable.from(chunks);
    input.headers = { 'content-type': 'application/json' };
    return reportBody(input);
  }
  assert.deepEqual(await parse(Buffer.from(JSON.stringify(report))), report);
  const features = { profile: 'controller', modules: { 'core.host': 'not-applicable' } };
  const featuredReport = { ...report, features };
  assert.deepEqual(await parse(Buffer.from(JSON.stringify(featuredReport))), featuredReport);
  const frontendBuild = { profile: 'full', terminal: true, clipboard: true };
  const desktopBuild = {
    schemaVersion: 1, version: report.version, os: report.os, profile: 'agent',
    terminalExcluded: false, microphoneExcluded: true,
  };
  const preflight = {
    arch: 'arm64', requiredMiB: 256, space: 'enough',
    session: 'wayland', capture: 'approval-required', input: 'unknown',
  };
  for (const body of [report, featuredReport, { ...report, frontendBuild }, { ...report, desktopBuild }]) {
    const checkedReport = {
      ...body, preflight,
      policyObservation: {
        terminal: { version: 1, local: 'allow', effective: 'approval_required' },
        'clipboard.text-image': { version: 2, local: 'deny', effective: 'deny' },
      },
    };
    assert.deepEqual(await parse(Buffer.from(JSON.stringify(checkedReport))), checkedReport);
  }
  for (const profile of ['full', 'controller', 'agent']) {
    const buildReport = { ...report, frontendBuild: { ...frontendBuild, profile, clipboard: profile !== 'agent' } };
    assert.deepEqual(await parse(Buffer.from(JSON.stringify(buildReport))), buildReport);
  }
  for (const body of [
    { ...report, policyObservation: {} },
    { ...report, policyObservation: { terminal: { version: 1, local: 'deny', effective: 'allow' } } },
    { ...report, sequence: 0 }, { ...report, os: 'unknown' }, { ...report, ip: 'private' },
    { ...report, certificateExpiresAt: '2099-01-01T00:00:00.000Z' },
    { ...report, features: null }, { ...report, features: { ...features, modules: {} } },
    { ...featuredReport, ip: 'private' }, { ...featuredReport, version: undefined },
    { ...featuredReport, frontendBuild }, { ...report, frontendBuild: null },
    { ...featuredReport, frontendBuild, preflight },
    { ...featuredReport, desktopBuild }, { ...report, frontendBuild, desktopBuild },
    { ...report, desktopBuild: { ...desktopBuild, os: 'windows' } },
    { ...report, desktopBuild: { ...desktopBuild, version: '1.0.1' } },
    { ...report, desktopBuild: { ...desktopBuild, extra: true } },
    { ...report, os: 'windows', preflight },
    { ...report, preflight: { ...preflight, session: 'x11' } },
    { ...report, preflight: { ...preflight, path: '/private' } },
    { ...report, frontendBuild: { ...frontendBuild, profile: 'agent' } },
    { ...report, frontendBuild: { ...frontendBuild, terminal: 'true' } },
    { ...report, frontendBuild: { ...frontendBuild, manifest: '/private/module-chunks.json' } },
    { ...report, frontendBuild: { ...frontendBuild, clipboard: undefined } },
  ]) {
    await assert.rejects(parse(Buffer.from(JSON.stringify(body))), { status: 400, code: 'invalid-report' });
  }
  await assert.rejects(parse(Buffer.from([0xff])), { status: 400, code: 'invalid-report' });
  await assert.rejects(parse(Buffer.alloc(BODY_LIMIT), Buffer.from('x')), { status: 413, code: 'body-too-large' });
});

function certificates(dir) {
  const openssl = (...args) => execFileSync('openssl', args, { cwd: dir, stdio: 'ignore' });
  openssl('req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=Management test CA', '-addext', 'basicConstraints=critical,CA:TRUE',
    '-keyout', 'ca.key', '-out', 'ca.pem');
  for (const name of ['server', 'device']) {
    openssl('req', '-newkey', 'rsa:2048', '-nodes', '-subj', `/CN=${name}`,
      '-keyout', `${name}.key`, '-out', `${name}.csr`);
    openssl('x509', '-req', '-CA', 'ca.pem', '-CAkey', 'ca.key', '-CAcreateserial', '-days', '2',
      '-in', `${name}.csr`, '-out', `${name}.pem`, '-extfile', `${name}.ext`);
  }
}

async function availablePorts() {
  const sockets = [createServer(), createServer()];
  try {
    await Promise.all(sockets.map(socket => once(socket.listen(0, '127.0.0.1'), 'listening')));
    return sockets.map(socket => socket.address().port);
  } finally {
    await Promise.all(sockets.map(socket => new Promise(resolve => socket.close(resolve))));
  }
}

function exchange(options, body) {
  return new Promise((resolve, reject) => {
    const req = request({ ...options, hostname: '127.0.0.1', agent: false }, res => {
      const chunks = [];
      res.on('data', chunk => chunks.push(chunk));
      res.on('error', reject);
      res.on('end', () => resolve({
        status: res.statusCode, headers: res.headers, body: Buffer.concat(chunks).toString(),
      }));
    });
    req.on('error', reject);
    req.end(body);
  });
}

function expectError(response, status, code) {
  assert.equal(response.status, status);
  assert.deepEqual(JSON.parse(response.body), { code });
  assert.equal(response.headers['cache-control'], 'no-store');
}

async function serverFixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-management-server-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const [browserPort, reportPort] = await availablePorts();
  const config = fixture(dir, browserPort, reportPort);
  await mkdir(join(config.ui, 'assets'), { recursive: true });
  await Promise.all([
    writeFile(join(config.ui, 'index.html'), '<script type="module" src="/assets/index.js"></script>'),
    writeFile(join(config.ui, 'assets', 'index.js'), 'export {};'),
    writeFile(join(dir, 'private.js'), 'private data'),
    writeFile(join(dir, 'server.ext'), 'subjectAltName=DNS:console.localhost,IP:127.0.0.1\nextendedKeyUsage=serverAuth\n'),
    writeFile(join(dir, 'device.ext'), 'extendedKeyUsage=clientAuth\n'),
  ]);
  await symlink(join(dir, 'private.js'), join(config.ui, 'assets', 'private.js'));
  certificates(dir);
  return { config, dir, browserPort, reportPort };
}

test('zero browser port fails before registry mutation', async t => {
  const createRegistry = t.mock.fn();
  await assert.rejects(startServer(fixture(tmpdir(), 0), { createRegistry }),
    /Invalid configuration: origin/);
  assert.equal(createRegistry.mock.callCount(), 0);
});

test('administrator MFA startup configuration accepts omission and booleans only', async t => {
  for (const requireAdminMfa of [false, true]) {
    const config = fixture(tmpdir());
    const defaults = validateConfig(config);
    config.oidc.requireAdminMfa = requireAdminMfa;
    assert.deepEqual(validateConfig(config), defaults);
  }

  const createAuth = t.mock.fn();
  const createRegistry = t.mock.fn();
  for (const requireAdminMfa of [undefined, null, 'true', 'false', 0, 1, [], {}]) {
    const config = fixture(tmpdir());
    config.oidc.requireAdminMfa = requireAdminMfa;
    await assert.rejects(startServer(config, { createAuth, createRegistry }),
      /Invalid configuration: oidc\.requireAdminMfa/);
  }
  assert.equal(createAuth.mock.callCount(), 0);
  assert.equal(createRegistry.mock.callCount(), 0);
});

test('startup shares the validated OIDC policy and member scopes across auth and registry', async t => {
  const { config } = await serverFixture(t);
  const admin = { ...config.members[0], role: 'admin', sites: ['s1'] };
  config.members[0] = admin;
  config.oidc.requireAdminMfa = true;
  const issuer = config.oidc.issuer;
  const createAuth = t.mock.fn(() => ({}));
  const createRegistry = t.mock.fn(() => ({ close() {} }));

  const starting = startServer(config, { createAuth, createRegistry });
  config.oidc.requireAdminMfa = false;
  config.oidc.issuer = 'https://localhost:9445/changed';
  admin.role = 'viewer';
  admin.sites.length = 0;
  config.members.push({ ...admin, id: 'late', subject: 'late' });
  const server = await starting;
  t.after(() => server.close());

  assert.equal(createAuth.mock.callCount(), 1);
  assert.equal(createRegistry.mock.callCount(), 1);
  for (const dependency of [createAuth, createRegistry]) {
    const [received] = dependency.mock.calls[0].arguments;
    assert.equal(received.oidc.requireAdminMfa, true);
    assert.equal(received.oidc.issuer, issuer);
    assert.deepEqual(received.members.map(member => [member.id, member.role, member.sites]),
      [[admin.id, 'admin', ['s1']]]);
  }
});

test('server startup snapshots validated member teams before yielding', async t => {
  const { config } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'fixture-admin', role: 'admin', sites: [] };
  config.members.push(admin);
  const memberIds = [viewer.id];
  const team = { id: 'original', label: '원래 팀', memberIds };
  config.memberTeams = [team];
  let registry;
  const starting = startServer(config, {
    createAuth: () => ({}),
    createRegistry(options) {
      registry = createRegistry(options);
      return registry;
    },
  });
  memberIds.splice(0, 1, admin.id);
  team.label = '수정된 팀';
  config.memberTeams.push({ id: 'late', label: '추가된 팀', memberIds: [] });
  const server = await starting;
  t.after(() => server.close());

  const page = registry.memberScopes(admin, new URLSearchParams({ team: '*' }));
  assert.deepEqual(page.teams, [{ id: 'original', label: '원래 팀' }]);
  assert.deepEqual(page.items.map(({ id, teamIds }) => [id, teamIds]), [
    [admin.id, []], [viewer.id, ['original']],
  ]);
});

test('occupied report port prevents registry reconciliation and releases the console', async t => {
  const { config, browserPort, reportPort } = await serverFixture(t);
  const occupied = createServer();
  await once(occupied.listen(reportPort, '127.0.0.1'), 'listening');
  t.after(() => new Promise(resolve => occupied.close(resolve)));
  const createRegistry = t.mock.fn(() => ({ close() {} }));
  await assert.rejects(startServer(config, { createAuth: () => ({}), createRegistry }),
    { code: 'EADDRINUSE' });
  assert.equal(createRegistry.mock.callCount(), 0);
  await assert.rejects(exchange({ port: browserPort, servername: 'console.localhost' }),
    { code: 'ECONNREFUSED' });
  const consolePort = createServer();
  await once(consolePort.listen(browserPort, '127.0.0.1'), 'listening');
  await new Promise(resolve => consolePort.close(resolve));
});

test('both listeners reject traffic during registry open and close on failure', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const ca = await readFile(config.tls.deviceCa);
  const cert = await readFile(join(dir, 'device.pem'));
  const key = await readFile(join(dir, 'device.key'));
  const probes = [
    { port: browserPort, ca, servername: 'console.localhost', headers: { Host: `console.localhost:${browserPort}` } },
    { port: reportPort, ca, cert, key },
  ];
  const failure = new Error('registry open failed');
  await assert.rejects(startServer(config, {
    createAuth: () => ({}),
    async createRegistry() {
      await Promise.all(probes.map(options => assert.rejects(exchange(options), { code: 'ECONNRESET' })));
      throw failure;
    },
  }), error => error === failure);
  for (const options of probes) await assert.rejects(exchange(options), { code: 'ECONNREFUSED' });
});

test('report readiness uses a strict, read-only mTLS endpoint', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const response = { state: 'initial', hasReport: false, collectionOutage: false };
  const reportReadiness = t.mock.fn((_fingerprint, body) => {
    if (body.id !== 'pc1') throw Object.assign(new Error('private diagnostic'), { status: 403 });
    return response;
  });
  const report = t.mock.fn();
  const server = await startServer(config, {
    createAuth: async () => ({}),
    createRegistry: () => ({ reportReadiness, report, close() {} }),
  });
  t.after(() => server.close());

  const path = API + '/report-readiness';
  const payload = { id: 'pc1', generation: 1, localSequence: null };
  const send = (options = {}, headers = {}, body = JSON.stringify(payload)) => exchange({
    port: reportPort, ca, cert, key, method: 'POST', path,
    headers: { Host: `127.0.0.1:${reportPort}`, 'Content-Type': 'application/json', ...headers },
    ...options,
  }, body);
  expectError(await exchange({
    port: browserPort, ca, servername: 'console.localhost', method: 'POST', path,
    headers: { Host: `console.localhost:${browserPort}`, Authorization: `Bearer ${'a'.repeat(64)}` },
  }), 404, 'not-found');
  await assert.rejects(send({ cert: undefined, key: undefined }));
  for (const method of ['GET', 'PUT', 'OPTIONS']) {
    expectError(await send({ method }, {}, ''), 404, 'not-found');
  }
  for (const query of ['?', '?id=pc1']) {
    expectError(await send({ path: path + query }), 400, 'invalid-readiness');
  }
  for (const header of ['Cookie', 'Origin', 'Authorization']) {
    expectError(await send({}, { [header]: '' }), 403, 'forbidden');
  }
  expectError(await send({}, { X: Array(1001).fill('1'), Authorization: `Bearer ${'e'.repeat(64)}` }),
    403, 'forbidden');
  assert.equal((await send({}, { X: '1'.repeat(8192) })).status, 431);

  for (const type of ['text/plain', ['application/json', 'application/json']]) {
    expectError(await send({}, { 'Content-Type': type }), 400, 'invalid-readiness');
  }
  for (const body of [
    null, [], { ...payload, id: 'invalid id' }, { ...payload, generation: 0 },
    { ...payload, generation: Number.MAX_SAFE_INTEGER + 1 },
    { ...payload, localSequence: 0 }, { ...payload, localSequence: 1.5 },
    { ...payload, localSequence: '1' }, { ...payload, localSequence: Number.MAX_SAFE_INTEGER },
    { id: 'pc1', generation: 1 }, { ...payload, sequence: 1 },
    { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' },
  ]) {
    expectError(await send({}, {}, JSON.stringify(body)), 400, 'invalid-readiness');
  }
  for (const body of ['{', Buffer.from([0xff])]) {
    expectError(await send({}, {}, body), 400, 'invalid-readiness');
  }
  for (const headers of [{ 'Content-Length': BODY_LIMIT + 1 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({}, headers, ' '.repeat(BODY_LIMIT + 1)), 413, 'body-too-large');
  }
  expectError(await send({ path: API + '/reports' }), 400, 'invalid-report');
  assert.equal(reportReadiness.mock.callCount(), 0);
  assert.equal(report.mock.callCount(), 0);

  const unbound = { ...payload, id: 'pc2' };
  expectError(await send({}, {}, JSON.stringify(unbound)), 403, 'forbidden');
  assert.deepEqual(reportReadiness.mock.calls[0].arguments, [fingerprint, unbound]);

  const current = { ...payload, generation: Number.MAX_SAFE_INTEGER, localSequence: Number.MAX_SAFE_INTEGER - 1 };
  for (const body of [payload, current]) {
    const result = await send({}, {
      'Content-Type': 'application/json; charset=utf-8', 'X-Certificate-Fingerprint': 'forged',
    }, JSON.stringify(body));
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'application/json');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(result.body), response);
  }
  assert.deepEqual(reportReadiness.mock.calls.slice(1).map(call => call.arguments),
    [[fingerprint, payload], [fingerprint, current]]);
  assert.equal(report.mock.callCount(), 0);
});

test('report lease dispatches bounded commands only on the mTLS report listener', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const operationId = 'aaaaaaaa-0000-4000-8000-000000000000';
  const expiresAt = '2026-12-28T00:01:00.000Z';
  const reportLease = t.mock.fn((_fingerprint, body) => {
    if (body.id !== 'pc1') throw Object.assign(new Error('private diagnostic'), { status: 403 });
    if (body.sequence === 1) return { state: 'idle' };
    return { state: body.action === 'claim' ? 'leased' : 'started', operationId, attempt: 1, expiresAt };
  });
  const report = t.mock.fn();
  const server = await startServer(config, {
    createAuth: async () => ({}),
    createRegistry: () => ({ reportLease, report, close() {} }),
  });
  t.after(() => server.close());

  const path = API + '/report-lease';
  const claim = { action: 'claim', id: 'pc1', generation: 1,
    requestId: 'bbbbbbbb-0000-4000-8000-000000000000', sequence: 2 };
  const start = { ...claim, action: 'start', operationId, attempt: 1 };
  const options = { port: reportPort, ca, cert, key, method: 'POST', path };
  const baseHeaders = { Host: `127.0.0.1:${reportPort}`, 'Content-Type': 'application/json' };
  const send = (overrides = {}, headers = {}, body = JSON.stringify(claim)) =>
    exchange({ ...options, ...overrides, headers: { ...baseHeaders, ...headers } }, body);

  expectError(await exchange({
    port: browserPort, ca, cert, key, servername: 'console.localhost', method: 'POST', path,
    headers: { ...baseHeaders, Host: `console.localhost:${browserPort}` },
  }, JSON.stringify(claim)), 404, 'not-found');
  await assert.rejects(send({ cert: undefined, key: undefined }));
  execFileSync('openssl', ['req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '2',
    '-subj', '/CN=Untrusted device', '-keyout', 'untrusted.key', '-out', 'untrusted.pem'],
  { cwd: dir, stdio: 'ignore' });
  await assert.rejects(send({
    cert: await readFile(join(dir, 'untrusted.pem')), key: await readFile(join(dir, 'untrusted.key')),
  }));
  for (const method of ['GET', 'PUT', 'OPTIONS']) {
    expectError(await send({ method }, {}, ''), 404, 'not-found');
  }
  for (const alternate of [path + '/', path.replace('report-lease', '%72eport-lease')]) {
    expectError(await send({ path: alternate }), 404, 'not-found');
  }
  for (const query of ['?', '?id=pc1']) {
    expectError(await send({ path: path + query }), 400, 'invalid-report-lease');
  }
  for (const header of ['Cookie', 'Origin', 'Authorization']) {
    expectError(await send({}, { [header]: '' }), 403, 'forbidden');
  }
  for (const type of ['text/plain', ['application/json', 'application/json']]) {
    expectError(await send({}, { 'Content-Type': type }), 400, 'invalid-report-lease');
  }
  for (const body of [
    null, [], { ...claim, id: 'invalid id' }, { ...claim, action: 'unknown' },
    { ...claim, requestId: claim.requestId.toUpperCase() }, { ...claim, generation: 0 },
    { ...claim, sequence: Number.MAX_SAFE_INTEGER + 1 }, { ...claim, operationId },
    { ...start, operationId: undefined }, { ...start, attempt: 4 }, { ...start, attempt: '1' },
  ]) {
    expectError(await send({}, {}, JSON.stringify(body)), 400, 'invalid-report-lease');
  }
  for (const body of ['{', Buffer.from([0xff])]) {
    expectError(await send({}, {}, body), 400, 'invalid-report-lease');
  }
  for (const headers of [{ 'Content-Length': BODY_LIMIT + 1 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({}, headers, ' '.repeat(BODY_LIMIT + 1)), 413, 'body-too-large');
  }
  const stalled = request({
    ...options, hostname: '127.0.0.1', agent: false,
    headers: { ...baseHeaders, 'Content-Length': 1 },
  });
  try {
    const response = once(stalled, 'response');
    stalled.flushHeaders();
    const [result] = await response;
    assert.equal(result.statusCode, 408);
    const chunks = [];
    for await (const chunk of result) chunks.push(chunk);
    assert.deepEqual(JSON.parse(Buffer.concat(chunks)), { code: 'request-timeout' });
  } finally {
    stalled.destroy();
  }
  assert.equal(reportLease.mock.callCount(), 0);

  const unbound = { ...claim, id: 'pc2' };
  expectError(await send({}, {}, JSON.stringify(unbound)), 403, 'forbidden');
  const idle = { ...claim, sequence: 1 };
  for (const [body, expected] of [
    [idle, { state: 'idle' }],
    [claim, { state: 'leased', operationId, attempt: 1, expiresAt }],
    [start, { state: 'started', operationId, attempt: 1, expiresAt }],
  ]) {
    const result = await send({}, {
      'Content-Type': 'application/json; charset=utf-8', 'X-Certificate-Fingerprint': 'forged',
    }, JSON.stringify(body));
    assert.equal(result.status, 200);
    assert.equal(result.headers['content-type'], 'application/json');
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.deepEqual(JSON.parse(result.body), expected);
  }
  assert.deepEqual(reportLease.mock.calls.map(call => call.arguments),
    [unbound, idle, claim, start].map(body => [fingerprint, body]));
  assert.equal(report.mock.callCount(), 0);
});

test('clients HTTPS validates assignment gap queries and restricts them to administrators', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  config.members.push(admin);
  const ca = await readFile(config.tls.deviceCa);
  const server = await startServer(config, {
    createAuth: async () => ({
      member: req => [viewer, admin].find(member => req.headers.cookie === `test=${member.id}`),
    }),
  });
  t.after(() => server.close());

  const send = (path, headers = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: API + path,
    headers: { Host: `console.localhost:${browserPort}`, ...headers },
  });
  const scope = async member => {
    const Cookie = `test=${member.id}`;
    const response = await send('/me', { Cookie });
    assert.equal(response.status, 200);
    return { Cookie, 'X-Rete-Scope-Revision': JSON.parse(response.body).scopeRevision };
  };
  const adminHeaders = await scope(admin);
  const viewerHeaders = await scope(viewer);

  for (const assignmentGap of ['group', 'owner', 'tags', 'any']) {
    const query = new URLSearchParams({ assignmentGap, site: 's1', q: 'PC 1', os: 'unknown' });
    const response = await send(`/clients?${query}`, adminHeaders);
    assert.equal(response.status, 200);
    const page = JSON.parse(response.body);
    assert.equal(page.assignmentGap, assignmentGap);
    assert.deepEqual(page.items.map(row => row.id), ['pc1']);
    expectError(await send(`/clients?${query}`, viewerHeaders), 403, 'forbidden');
  }
  for (const query of ['assignmentGap=', 'assignmentGap=all', 'assignmentGap=any&assignmentGap=any']) {
    expectError(await send(`/clients?${query}`, adminHeaders), 400, 'invalid-query');
  }
  expectError(await send('/clients?assignmentGap=any'), 401, 'unauthenticated');
  expectError(await send('/clients?assignmentGap=any', { Cookie: adminHeaders.Cookie }), 403, 'forbidden');
  for (const headers of [adminHeaders, viewerHeaders]) {
    for (const versionSource of ['desktop', 'other', 'unreported']) {
      const response = await send(`/clients?versionSource=${versionSource}`, headers);
      assert.equal(response.status, 200);
      const page = JSON.parse(response.body);
      assert.equal(page.versionSource, versionSource);
      assert.deepEqual(page.versionSourceCounts, { desktop: 0, other: 0, unreported: 1 });
      assert.deepEqual(page.items.map(row => [row.id, row.versionSource]),
        versionSource === 'unreported' ? [['pc1', 'unreported']] : []);
    }
    for (const query of ['versionSource=', 'versionSource=unknown', 'versionSource=desktop&versionSource=desktop']) {
      expectError(await send(`/clients?${query}`, headers), 400, 'invalid-query');
    }
  }
  expectError(await send('/clients?versionSource=desktop'), 401, 'unauthenticated');
  expectError(await send('/clients?versionSource=desktop', { Cookie: viewerHeaders.Cookie }), 403, 'forbidden');
  const ordinary = await send('/clients', viewerHeaders);
  assert.equal(ordinary.status, 200);
  const page = JSON.parse(ordinary.body);
  assert.equal(Object.hasOwn(page, 'assignmentGap'), false);
  assert.equal(Object.hasOwn(page, 'versionSource'), false);
  assert.deepEqual(page.versionSourceCounts, { desktop: 0, other: 0, unreported: 1 });
  assert.deepEqual(page.items.map(row => row.id), ['pc1']);
});

test('HTTPS console and mTLS report listeners enforce distinct boundaries', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const fingerprint = new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();
  const reports = [];
  let expireDuringMe = false;
  let remainingMs = 123456;
  const auth = {
    member: req => req.headers.cookie === '__Host-test=valid' ? config.members[0] : null,
    async handle(req) {
      if (req.url.startsWith('/auth/callback?')) throw new Error('private diagnostic');
      return false;
    },
  };
  const server = await startServer(config, {
    createAuth: async () => auth,
    createRegistry: () => ({
      me: member => {
        if (expireDuringMe) remainingMs = null;
        return { scopeRevision: 'revision', principal: member.id };
      },
      list: (member, params) => ({ query: Object.fromEntries(params), principal: member.id }),
      detail: (_member, id) => {
        if (id !== 'pc1') throw Object.assign(new Error('private diagnostic'), { status: 404, code: 'missing' });
        return { device: { id }, scopeRevision: 'revision' };
      },
      report: (identity, body) => {
        reports.push({ identity, body });
        return { accepted: true };
      },
      close() {},
    }),
  });

  t.after(() => server.close());
  const consoleRequest = (path, headers = {}, method = 'GET') => exchange({
    port: browserPort, ca, servername: 'console.localhost', method, path,
    headers: { Host: `console.localhost:${browserPort}`, ...headers },
  });
  const signedIn = { Cookie: '__Host-test=valid' };
  const scoped = { ...signedIn, 'X-Rete-Scope-Revision': 'revision' };

  const index = await consoleRequest('/');
  assert.equal(index.status, 200);
  assert.match(index.headers['content-security-policy'], /script-src 'self'/);
  assert.match(index.body, /\/assets\/index.js/);
  assert.match((await consoleRequest('/assets/index.js')).headers['content-type'], /javascript/);
  expectError(await consoleRequest('/', { Host: `CONSOLE.localhost:${browserPort}` }), 403, 'forbidden');
  for (const path of ['/index.html', '/assets/private.js', '/assets/%2e%2e/index.html', '/assets/%2findex.js']) {
    expectError(await consoleRequest(path), 404, 'not-found');
  }
  expectError(await consoleRequest(`${API}/me`, { 'X-Rete-Member': 'm1' }), 401, 'unauthenticated');
  const sessionRevisionHeader = 'x-rete-session-revision';
  const remainingHeader = 'x-rete-session-remaining-ms';
  const legacyMe = await consoleRequest(`${API}/me`, signedIn);
  assert.equal(legacyMe.status, 200);
  assert.deepEqual(JSON.parse(legacyMe.body), { scopeRevision: 'revision', principal: 'm1' });
  assert.ok(legacyMe.headers[sessionRevisionHeader] === undefined, 'legacy adapter omits revision');
  assert.ok(legacyMe.headers[remainingHeader] === undefined, 'legacy adapter omits remaining time');

  const sessionRevision = 'a'.repeat(32);
  let revisionReads = 0;
  auth.sessionRevision = () => {
    revisionReads++;
    return sessionRevision;
  };
  auth.sessionRemainingMs = () => remainingMs;
  const me = await consoleRequest(`${API}/me`, signedIn);
  assert.equal(me.status, 200);
  assert.ok(me.headers[sessionRevisionHeader] === sessionRevision, 'successful /me exposes revision');
  assert.ok(me.headers[remainingHeader] === '123456', 'successful /me exposes one decimal value');
  assert.ok(me.body === legacyMe.body, '/me JSON is unchanged');
  const unauthenticated = await consoleRequest(`${API}/me`);
  expectError(unauthenticated, 401, 'unauthenticated');
  const wrongMethod = await consoleRequest(`${API}/me`, signedIn, 'POST');
  assert.ok(wrongMethod.status >= 400, 'non-GET /me is rejected');
  for (const response of [
    unauthenticated, wrongMethod, await consoleRequest('/', signedIn),
    await consoleRequest(`${API}/clients`, scoped),
    await consoleRequest(`${API}/clients/pc1`, scoped),
  ]) {
    assert.ok(response.headers[sessionRevisionHeader] === undefined, 'only successful GET /me exposes revision');
    assert.ok(response.headers[remainingHeader] === undefined, 'only successful GET /me exposes remaining time');
    assert.ok(!response.body.includes(sessionRevision), 'revision does not appear in response body');
  }
  assert.equal(revisionReads, 1);
  expireDuringMe = true;
  const expired = await consoleRequest(`${API}/me`, signedIn);
  expireDuringMe = false;
  expectError(expired, 401, 'unauthenticated');
  assert.ok(expired.headers[sessionRevisionHeader] === undefined, 'expired /me omits revision');
  assert.ok(expired.headers[remainingHeader] === undefined, 'expired /me omits remaining time');
  expectError(await consoleRequest(`${API}/clients`, signedIn), 403, 'forbidden');
  expectError(await consoleRequest(`${API}/clients`, { ...scoped, 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await consoleRequest(`${API}/clients?sort=invalid`, scoped), 400, 'invalid-query');
  assert.deepEqual(JSON.parse((await consoleRequest(`${API}/clients?sort=version`, scoped)).body),
    { query: { sort: 'version' }, principal: 'm1' });
  for (const query of [
    { feature: 'clipboard.text-image' },
    { reportMode: 'accepting' },
    { reportMode: 'suspended', feature: 'terminal', featureStatus: 'unknown', versionState: 'below' },
    { feature: 'terminal', featureStatus: 'unknown', versionState: 'below' },
    { feature: 'core.host', featureStatus: 'not-applicable' },
  ]) {
    const response = await consoleRequest(`${API}/clients?${new URLSearchParams(query)}`, scoped);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), { query, principal: 'm1' });
  }
  for (const query of [
    'feature=', 'feature=unsupported', 'featureStatus=available',
    'feature=terminal&featureStatus=', 'feature=terminal&featureStatus=unsupported',
    'feature=terminal&featureStatus=not-applicable',
    'feature=terminal&feature=core.host',
    'feature=core.host&featureStatus=available&featureStatus=unknown',
    'reportMode=', 'reportMode=suspend', 'reportMode=accepting&reportMode=suspended',
  ]) {
    expectError(await consoleRequest(`${API}/clients?${query}`, scoped), 400, 'invalid-query');
  }
  expectError(await consoleRequest(`${API}/clients?feature=`), 401, 'unauthenticated');
  expectError(await consoleRequest(`${API}/clients?feature=`, signedIn), 403, 'forbidden');
  expectError(await consoleRequest(`${API}/clients?reportMode=`), 401, 'unauthenticated');
  expectError(await consoleRequest(`${API}/clients?reportMode=`, signedIn), 403, 'forbidden');
  assert.equal((await consoleRequest(`${API}/clients/pc1`, scoped)).status, 200);
  expectError(await consoleRequest(`${API}/clients/missing`, scoped), 404, 'not-found');
  expectError(await consoleRequest('/auth/callback?code=private', signedIn), 400, 'oauth-error');
  expectError(await consoleRequest(`${API}/reports`, {}, 'POST'), 404, 'not-found');

  const report = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' };
  const send = (body, options = {}, headers = {}) => exchange({
    port: reportPort, ca, cert, key, method: 'POST', path: `${API}/reports`,
    headers: { Host: `127.0.0.1:${reportPort}`, 'Content-Type': 'application/json', ...headers },
    ...options,
  }, JSON.stringify(body));
  await assert.rejects(send(report, { cert: undefined, key: undefined }));
  expectError(await send(report, {}, { Host: `console.localhost:${reportPort}` }), 403, 'forbidden');
  expectError(await send(report, { path: `${API}/me` }), 404, 'not-found');
  expectError(await send({ ...report, sequence: 0 }), 400, 'invalid-report');
  expectError(await send({ ...report, hostname: 'private' }), 400, 'invalid-report');
  expectError(await send({ ...report, policyObservation: { terminal: 'allow' } }), 400, 'invalid-report');
  expectError(await send({ ...report, version: 'x'.repeat(4100) }), 413, 'body-too-large');
  const browserHeaders = {
    Cookie: signedIn.Cookie,
    Authorization: `Bearer ${'a'.repeat(64)}`,
    Origin: config.origin,
  };
  for (const [header, value] of Object.entries(browserHeaders)) {
    expectError(await send(report, {}, { [header]: value }), 403, 'forbidden');
    expectError(await send(report, {}, { [header]: '' }), 403, 'forbidden');
  }
  expectError(await send(report, {}, browserHeaders), 403, 'forbidden');
  expectError(await send({ ...report, version: 'x'.repeat(4100) }, {}, browserHeaders), 403, 'forbidden');
  assert.deepEqual(reports, []);
  const observed = {
    ...report, policyObservation: { terminal: { version: 1, local: 'allow', effective: 'deny' } },
  };
  const accepted = await send(observed, {}, { 'X-Certificate-Fingerprint': 'forged' });
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), { accepted: true });
  assert.deepEqual(reports, [{ identity: fingerprint, body: observed }]);
});

test('retired HTTPS route forwards only valid queries from scoped administrators', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const page = { scopeRevision: 'revision', total: 0, items: [], nextCursor: null };
  const retired = t.mock.fn(() => page);
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ['admin', 'viewer'].includes(req.headers.cookie)
        ? { role: req.headers.cookie } : null,
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: 'revision', permissions: { organization: member.role === 'admin' },
      }),
      retired,
      close() {},
    }),
  });
  t.after(() => server.close());
  const path = `${API}/retired`;
  const query = { q: 'Pc_1', site: '서울 + &', cursor: 'opaque+/=' };
  const read = (suffix, cookie, revision = 'revision', method = 'GET') => exchange({
    port: browserPort, ca, servername: 'console.localhost', method, path: path + suffix,
    headers: {
      Host: `console.localhost:${browserPort}`,
      ...(cookie !== null && { Cookie: cookie }),
      ...(revision !== null && { 'X-Rete-Scope-Revision': revision }),
    },
  });
  expectError(await read('?q=', null), 401, 'unauthenticated');
  expectError(await read('?q=', 'viewer'), 403, 'forbidden');
  for (const revision of [null, 'stale', ['revision', 'revision']]) {
    expectError(await read('', 'admin', revision), 403, 'forbidden');
  }
  for (const invalid of [
    'q=', 'q=abc&%71=def', 'site=', 'site=a&site=b', 'q=%C3%A9', 'collection=all',
    'stage=awaiting&collection=all&age=day',
    'retiredFrom=', 'retiredTo=', 'retiredFrom=0000-01-01', 'retiredTo=2025-02-29',
    'retiredFrom=2024-04-31', 'retiredTo=2024-2-29', 'retiredFrom=%202024-02-29',
    'retiredFrom=2024-02-29&%72etiredFrom=2024-02-29',
    'retiredTo=2024-02-29&retiredTo=2024-03-01',
    'retiredFrom=2024-03-01&retiredTo=2024-02-29',
    `q=${'x'.repeat(65)}`, 'cursor=', 'cursor=a&cursor=b', 'limit=20',
  ]) {
    expectError(await read('?' + invalid, 'admin'), 400, 'invalid-query');
  }
  expectError(await read('', 'admin', 'revision', 'POST'), 404, 'not-found');
  expectError(await exchange({
    port: reportPort, ca, cert, key, method: 'GET', path,
    headers: { Host: `127.0.0.1:${reportPort}` },
  }), 404, 'not-found');
  assert.equal(retired.mock.callCount(), 0);

  const response = await read('?' + new URLSearchParams(query), 'admin');
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), page);
  assert.equal(retired.mock.callCount(), 1);
  const [member, params] = retired.mock.calls[0].arguments;
  assert.deepEqual(member, { role: 'admin' });
  assert.ok(params instanceof URLSearchParams);
  assert.deepEqual(Object.fromEntries(params), query);

  for (const dates of [
    { retiredFrom: '0001-01-01' }, { retiredTo: '9999-12-31' },
    { retiredFrom: '2024-02-29', retiredTo: '2024-02-29' },
    { retiredFrom: '2024-02-29', retiredTo: '2024-03-01' },
  ]) {
    const filters = { ...query, ...dates };
    assert.equal((await read('?' + new URLSearchParams(filters), 'admin')).status, 200);
    assert.deepEqual(Object.fromEntries(retired.mock.calls.at(-1).arguments[1]), filters);
  }
});

test('field recovery queue HTTPS route validates administrator scope and query before dispatch', async t => {
  const { config, browserPort } = await serverFixture(t);
  const ca = await readFile(config.tls.deviceCa);
  const admin = { role: 'admin' };
  const viewer = { role: 'viewer' };
  const page = {
    scopeRevision: 'revision', total: 0,
    counts: { none: 0, pending: 0, confirmed: 0 }, items: [], nextCursor: null,
  };
  const fieldRecoveryQueue = t.mock.fn((_member, params) => {
    if (params.has('cursor')) throw new RequestError(400, 'cursor-expired');
    return page;
  });
  const server = await startServer(config, {
    createAuth: () => ({ member: req => ({ admin, viewer })[req.headers.cookie] ?? null }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: 'revision', permissions: { organization: member === admin },
        ...(member === admin && { fieldRecoveryQueueSupported: true }),
      }),
      fieldRecoveryQueue,
      close() {},
    }),
  });
  t.after(() => server.close());
  const route = `${API}/field-recovery-queue`;
  const send = ({ path = route, cookie = 'admin', revision = 'revision', method = 'GET', headers, body } = {}) =>
    exchange({
      port: browserPort, ca, servername: 'console.localhost', path, method,
      headers: {
        Host: `console.localhost:${browserPort}`, Cookie: cookie,
        ...(revision !== null && { 'X-Rete-Scope-Revision': revision }),
        ...headers,
      },
    }, body);

  for (const [cookie, status, code] of [['anonymous', 401, 'unauthenticated'], ['viewer', 403, 'forbidden']]) {
    expectError(await send({ path: route + '?q=', cookie }), status, code);
  }
  expectError(await send({ headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
  for (const revision of [null, 'stale', ['revision', 'revision']]) {
    expectError(await send({ revision }), 403, 'forbidden');
  }
  for (const method of ['HEAD', 'POST']) {
    assert.equal((await send({ method })).status, 404);
  }
  for (const query of [
    'q=', 'q=%C3%A9', 'q=pc%0A', `q=${'a'.repeat(65)}`, 'q=a&%71=b',
    'site=', 'site=a&site=b', 'state=', 'state=Confirmed', 'state=all&state=none',
    'cursor=', 'cursor=a&cursor=b', 'limit=20',
  ]) {
    expectError(await send({ path: route + '?' + query }), 400, 'invalid-query');
  }
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ headers, body: '{}' }), 400, 'invalid-request');
  }
  assert.equal(fieldRecoveryQueue.mock.callCount(), 0);

  for (const cookie of ['admin', 'viewer']) {
    const response = await send({ path: `${API}/me`, cookie, revision: null });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), {
      scopeRevision: 'revision', permissions: { organization: cookie === 'admin' },
      ...(cookie === 'admin' && { fieldRecoveryQueueSupported: true }),
    });
  }
  const query = { q: 'Pc_1-A', site: '미등록 + &', state: 'confirmed' };
  for (const filters of [{}, query, { state: 'all' }, { state: 'none' }, { state: 'pending' }]) {
    const params = new URLSearchParams(filters);
    const response = await send({ path: params.size ? route + '?' + params : route });
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), page);
    const [member, forwarded] = fieldRecoveryQueue.mock.calls.at(-1).arguments;
    assert.equal(member, admin);
    assert.ok(forwarded instanceof URLSearchParams);
    assert.deepEqual(Object.fromEntries(forwarded), filters);
  }
  expectError(await send({ path: route + '?cursor=opaque%2B%2F%3D' }), 400, 'cursor-expired');
  assert.equal(fieldRecoveryQueue.mock.calls.at(-1).arguments[1].get('cursor'), 'opaque+/=');
});

test('onboarding HTTPS route authorizes before forwarding validated filters', async t => {
  const { config, browserPort } = await serverFixture(t);
  const ca = await readFile(config.tls.deviceCa);
  const page = { scopeRevision: 'revision', total: 0, items: [], nextCursor: null };
  const exceptionPage = { ...page, exceptionCounts: { none: 0, blocked: 0, ready: 0, scheduled: 0, mine: 0 } };
  const onboarding = t.mock.fn((_member, params) => {
    if (params.get('cursor') === 'expired') throw Object.assign(new Error(), { status: 400, code: 'cursor-expired' });
    return params.has('exception') ? exceptionPage : page;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ['admin', 'viewer'].includes(req.headers.cookie) ? { role: req.headers.cookie } : null,
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'revision', permissions: { organization: member.role === 'admin' } }),
      onboarding,
      close() {},
    }),
  });
  t.after(() => server.close());
  const read = (query, cookie = 'admin', revision = 'revision', extraHeaders = {}, body) => exchange({
    port: browserPort, ca, servername: 'console.localhost', method: 'GET',
    path: `${API}/onboarding${query}`,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: cookie,
      ...(revision !== null && { 'X-Rete-Scope-Revision': revision }),
      ...extraHeaders,
    },
  }, body);
  const invalidAge = '?stage=awaiting&collection=all&age=';
  const invalidReview = '?stage=planned&collection=all&review=';
  const invalidException = '?stage=planned&collection=all&exception=';
  expectError(await read(invalidException, 'anonymous'), 401, 'unauthenticated');
  expectError(await read(invalidException, 'viewer'), 403, 'forbidden');
  expectError(await read(invalidException, 'admin', 'stale'), 403, 'forbidden');
  expectError(await read(invalidReview, 'anonymous'), 401, 'unauthenticated');
  expectError(await read(invalidReview, 'viewer'), 403, 'forbidden');
  expectError(await read(invalidReview, 'admin', 'stale'), 403, 'forbidden');
  expectError(await read(invalidAge, 'anonymous'), 401, 'unauthenticated');
  expectError(await read(invalidAge, 'viewer'), 403, 'forbidden');
  expectError(await read(invalidAge, 'admin', 'revision', { Authorization: `Bearer ${'a'.repeat(64)}` }),
    401, 'unauthenticated');
  for (const revision of [null, 'stale', ['revision', 'revision']]) {
    expectError(await read(invalidAge, 'admin', revision), 403, 'forbidden');
  }
  for (const query of [
    '?stage=', '?stage=unknown', '?stage=Planned', '?stage=planned&%73tage=awaiting',
    '?q=', '?q=%C3%A9', `?q=${'x'.repeat(65)}`, '?q=pc1&q=pc2',
    '?site=', '?site=a&site=b', '?cursor=', '?cursor=a&cursor=b', '?limit=20',
    '?collection=', '?collection=unknown', '?collection=all&%63ollection=outage',
    '?stage=awaiting&collection=all&age=', '?stage=awaiting&collection=all&age=recent',
    '?stage=awaiting&collection=all&age=all&%61ge=day', '?stage=awaiting&age=day',
    '?collection=all&age=all', '?stage=planned&collection=all&age=day',
    '?stage=suspended&collection=all&age=unknown',
    invalidReview, '?stage=planned&collection=all&review=unknown',
    '?stage=planned&collection=all&review=all&%72eview=pending',
    '?stage=planned&review=all', '?collection=all&review=all',
    '?stage=awaiting&collection=all&review=all', '?stage=suspended&collection=all&review=all',
    '?stage=planned&collection=unknown&review=all', '?stage=planned&collection=all&review=all&age=all',
    invalidException, '?stage=planned&collection=all&exception=All',
    '?stage=planned&collection=all&exception=all&%65xception=mine',
    '?stage=planned&exception=all', '?collection=all&exception=all',
    '?stage=awaiting&collection=all&exception=all', '?stage=suspended&collection=all&exception=all',
    '?stage=planned&collection=all&age=all&exception=all',
    '?retiredFrom=2024-02-29', '?stage=planned&retiredTo=2024-03-01',
  ]) {
    expectError(await read(query), 400, 'invalid-query');
  }
  const bodyHeaders = { 'Content-Length': 2 };
  expectError(await read('?collection=all', 'anonymous', 'revision', bodyHeaders, '{}'),
    401, 'unauthenticated');
  expectError(await read('?collection=all', 'viewer', 'revision', bodyHeaders, '{}'),
    403, 'forbidden');
  expectError(await read('?collection=all', 'admin', 'revision', bodyHeaders, '{}'),
    400, 'invalid-request');
  assert.equal(onboarding.mock.callCount(), 0);

  for (const stage of [null, 'planned', 'awaiting', 'suspended']) {
    const query = { q: 'Pc_1', site: '서울 + &', cursor: 'opaque+/=', ...(stage && { stage }) };
    const response = await read('?' + new URLSearchParams(query));
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), page);
    const [member, params] = onboarding.mock.calls.at(-1).arguments;
    assert.deepEqual(member, { role: 'admin' });
    assert.ok(params instanceof URLSearchParams);
    assert.deepEqual(Object.fromEntries(params), query);
  }
  assert.equal(onboarding.mock.callCount(), 4);
  for (const collection of ['all', 'outage', 'unflagged']) {
    assert.equal((await read(`?collection=${collection}`)).status, 200);
    assert.equal(onboarding.mock.calls.at(-1).arguments[1].get('collection'), collection);
  }
  for (const age of ['all', 'day', 'unknown']) {
    const query = { stage: 'awaiting', collection: 'all', age };
    const response = await read('?' + new URLSearchParams(query));
    assert.equal(response.status, 200);
    assert.deepEqual(Object.fromEntries(onboarding.mock.calls.at(-1).arguments[1]), query);
  }
  for (const review of ['all', 'missing', 'pending', 'approved', 'revoked']) {
    const query = { stage: 'planned', collection: 'all', review };
    const response = await read('?' + new URLSearchParams(query));
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), page);
    assert.deepEqual(Object.fromEntries(onboarding.mock.calls.at(-1).arguments[1]), query);
  }
  for (const exception of ['all', 'none', 'blocked', 'ready', 'scheduled', 'mine']) {
    const query = { stage: 'planned', collection: 'unflagged', review: 'pending',
      q: 'Pc_1', site: '서울 + &', cursor: 'opaque+/=', exception };
    const response = await read('?' + new URLSearchParams(query));
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), exceptionPage);
    const [member, params] = onboarding.mock.calls.at(-1).arguments;
    assert.deepEqual(member, { role: 'admin' });
    assert.deepEqual(Object.fromEntries(params), query);
  }
  expectError(await read('?stage=planned&collection=all&exception=mine&cursor=expired'), 400, 'cursor-expired');
  expectError(await read('?stage=planned&collection=all&review=all&cursor=expired'), 400, 'cursor-expired');
  expectError(await read('?cursor=expired'), 400, 'cursor-expired');
});

test('onboarding HTTPS keeps counts across 41 rows and expires cursors from their first issue', async t => {
  const { config, browserPort } = await serverFixture(t);
  const ca = await readFile(config.tls.deviceCa);
  const operator = { ...config.members[0], role: 'admin', sites: [] };
  const viewer = { ...config.members[0], id: 'onboarding-viewer', role: 'viewer', subject: 'onboarding-viewer' };
  config.members = [operator, viewer];
  config.sites.push({ id: 's2', label: 'Site 2' });
  config.collectionOutages = [{ site: 's1', lastConfirmedAt: null }];
  config.plannedAssets = Array.from({ length: 42 }, (_, index) => ({
    id: `planned-${String(index).padStart(2, '0')}`, name: `Planned ${index}`,
    site: index === 41 ? 's2' : 's1',
  }));
  config.enrollmentCandidates = [{ id: 'planned-41', spkiSha256: 'a'.repeat(64) }];
  let registry;
  const server = await startServer(config, {
    createAuth: () => ({ member: req => req.headers.cookie === 'viewer' ? viewer : operator }),
    createRegistry: config => (registry = createRegistry(config)),
  });
  t.after(() => server.close());
  const revision = registry.me(operator).scopeRevision;
  for (const cookie of ['operator', 'viewer']) {
    const response = await exchange({
      port: browserPort, ca, servername: 'console.localhost', path: `${API}/me`,
      headers: { Host: `console.localhost:${browserPort}`, Cookie: cookie },
    });
    assert.equal(response.status, 200);
    const session = JSON.parse(response.body);
    for (const key of ['enrollmentReviewSupported', 'onboardingReviewSupported',
      'enrollmentExceptionSupported', 'onboardingExceptionSupported']) {
      assert.equal(Object.hasOwn(session, key), cookie === 'operator');
      if (cookie === 'operator') assert.equal(session[key], true);
    }
  }
  const reviewResponse = await exchange({
    port: browserPort, ca, servername: 'console.localhost',
    path: `${API}/onboarding?stage=planned&collection=unflagged&review=pending&site=s2`,
    headers: { Host: `console.localhost:${browserPort}`, 'X-Rete-Scope-Revision': revision },
  });
  assert.equal(reviewResponse.status, 200);
  assert.deepEqual(JSON.parse(reviewResponse.body), {
    scopeRevision: revision, total: 1, nextCursor: null,
    counts: {
      planned: { outage: 0, unflagged: 1 },
      awaiting: { outage: 0, unflagged: 0 },
      suspended: { outage: 0, unflagged: 0 },
    },
    items: [{
      id: 'planned-41', name: 'Planned 41', siteId: 's2', generation: null,
      stage: 'planned', collectionOutage: false, reviewState: 'pending',
    }],
  });
  const send = (cursor, collection = 'outage') => {
    const params = new URLSearchParams({ stage: 'planned', ...(collection && { collection }),
      ...(cursor && { cursor }) });
    return exchange({
      port: browserPort, ca, servername: 'console.localhost', method: 'GET',
      path: `${API}/onboarding?${params}`,
      headers: { Host: `console.localhost:${browserPort}`, 'X-Rete-Scope-Revision': revision },
    });
  };
  const counts = {
    planned: { outage: 41, unflagged: 1 },
    awaiting: { outage: 1, unflagged: 0 },
    suspended: { outage: 0, unflagged: 0 },
  };
  const page = async (cursor, expectedCounts = counts) => {
    const response = await send(cursor);
    assert.equal(response.status, 200);
    const result = JSON.parse(response.body);
    assert.equal(result.scopeRevision, revision);
    assert.equal(result.total, 41);
    assert.deepEqual(result.counts, expectedCounts);
    assert.ok(result.items.every(item => item.stage === 'planned' && item.collectionOutage === true));
    return result;
  };
  const start = Date.now();
  const clock = t.mock.method(Date, 'now', () => start);
  const first = await page();
  assert.ok(first.nextCursor);
  clock.mock.mockImplementation(() => start + 299_999);
  const second = await page(first.nextCursor);
  assert.ok(second.nextCursor);
  const third = await page(second.nextCursor);
  assert.deepEqual([first, second, third].map(result => result.items.length), [20, 20, 1]);
  assert.deepEqual([first, second, third].flatMap(result => result.items.map(item => item.id)),
    config.plannedAssets.slice(0, 41).map(asset => asset.id));
  assert.equal(third.nextCursor, null);
  assert.deepEqual(await page(first.nextCursor), second);
  const previousFirst = await page();
  assert.deepEqual(previousFirst.items, first.items);
  expectError(await send(first.nextCursor, 'all'), 400, 'cursor-expired');
  expectError(await send(first.nextCursor, null), 400, 'cursor-expired');
  clock.mock.mockImplementation(() => start + 300_000);
  expectError(await send(second.nextCursor), 400, 'cursor-expired');
  assert.deepEqual((await page(previousFirst.nextCursor)).items, second.items);

  const device = config.devices[0];
  assert.deepEqual(registry.report(device.fingerprint, {
    id: device.id, generation: device.generation, sequence: 1, os: 'linux', version: '1.0.0',
  }), { accepted: true });
  expectError(await send(previousFirst.nextCursor), 400, 'cursor-expired');
  assert.deepEqual((await page(undefined, { ...counts, awaiting: { outage: 0, unflagged: 0 } })).items,
    first.items);
});

test('enrollment audit HTTPS route protects reads and delegates all query validation', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const page = { scopeRevision: 'revision', total: 0, items: [], nextCursor: null };
  const enrollmentAudit = t.mock.fn((_member, params) => {
    if (params.getAll('action').length > 1 || params.has('unexpected')) {
      throw Object.assign(new Error(), { status: 400, code: 'invalid-query' });
    }
    if (params.get('cursor') === 'expired') {
      throw Object.assign(new Error(), { status: 400, code: 'cursor-expired' });
    }
    if (params.get('cursor') === 'access-failure') throw new Error('access audit failed');
    return page;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ['admin', 'viewer'].includes(req.headers.cookie) ? { role: req.headers.cookie } : null,
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'revision', permissions: { organization: member.role === 'admin' } }),
      enrollmentAudit,
      close() {},
    }),
  });
  t.after(() => server.close());
  const path = `${API}/enrollment-audit`;
  const read = (query, {
    cookie = 'admin', revision = 'revision', headers = {}, method = 'GET', body = undefined,
  } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', method, path: path + query,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: cookie,
      ...(revision !== null && { 'X-Rete-Scope-Revision': revision }),
      ...headers,
    },
  }, body);
  const invalid = '?action=&%61ction=revoke&unexpected=1';
  expectError(await read(invalid, { cookie: 'anonymous' }), 401, 'unauthenticated');
  expectError(await read(invalid, { cookie: 'viewer' }), 403, 'forbidden');
  expectError(await read(invalid, { headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }),
    401, 'unauthenticated');
  for (const revision of [null, 'stale', ['revision', 'revision']]) {
    expectError(await read(invalid, { revision }), 403, 'forbidden');
  }
  expectError(await read('', { method: 'POST' }), 404, 'not-found');
  expectError(await read('', { headers: { 'Content-Length': 2 }, body: '{}' }), 400, 'invalid-request');
  expectError(await exchange({
    port: reportPort, ca, cert, key, method: 'GET', path,
    headers: { Host: `127.0.0.1:${reportPort}` },
  }), 404, 'not-found');
  assert.equal(enrollmentAudit.mock.callCount(), 0);

  const filters = new URLSearchParams({ device: 'PC_1', site: ' 서울 + & ', action: 'approve', cursor: 'opaque+/=' });
  const response = await read('?' + filters);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), page);
  expectError(await read(invalid), 400, 'invalid-query');
  expectError(await read('?cursor=expired'), 400, 'cursor-expired');
  expectError(await read('?cursor=access-failure'), 503, 'unavailable');
  assert.equal(enrollmentAudit.mock.callCount(), 4);
  const [member, params] = enrollmentAudit.mock.calls[0].arguments;
  assert.deepEqual(member, { role: 'admin' });
  assert.ok(params instanceof URLSearchParams);
  assert.deepEqual([...params], [...filters]);
  assert.deepEqual([...enrollmentAudit.mock.calls[1].arguments[1]], [
    ['action', ''], ['action', 'revoke'], ['unexpected', '1'],
  ]);
});

test('assignment history HTTPS route authorizes before validating its query', async t => {
  const { config, browserPort } = await serverFixture(t);
  const ca = await readFile(config.tls.deviceCa);
  const page = { scopeRevision: 'revision', total: 0, items: [], nextCursor: null };
  const receipts = t.mock.fn((_member, params) => {
    if (params.get('cursor') === 'expired') throw Object.assign(new Error(), { status: 400, code: 'cursor-expired' });
    return page;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ['admin', 'viewer'].includes(req.headers.cookie) ? { role: req.headers.cookie } : null,
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'revision', permissions: { organization: member.role === 'admin' } }),
      receipts,
      close() {},
    }),
  });
  t.after(() => server.close());
  const read = (query, cookie = 'admin', revision = 'revision') => exchange({
    port: browserPort, ca, servername: 'console.localhost', method: 'GET',
    path: `${API}/assignment-receipts${query}`,
    headers: { Host: `console.localhost:${browserPort}`, Cookie: cookie, 'X-Rete-Scope-Revision': revision },
  });
  expectError(await read('?device=', 'anonymous'), 401, 'unauthenticated');
  expectError(await read('?device=', 'viewer'), 403, 'forbidden');
  expectError(await read('?device=', 'admin', 'stale'), 403, 'forbidden');
  expectError(await read('', 'admin', ['revision', 'revision']), 403, 'forbidden');
  for (const query of [
    '?device=', '?device=pc%2F1', '?operationId=', '?operationId=invalid', '?cursor=',
    '?device=pc1&%64evice=pc2', '?cursor=a&cursor=b', '?limit=20',
  ]) {
    expectError(await read(query), 400, 'invalid-query');
  }
  assert.equal(receipts.mock.callCount(), 0);

  const query = { device: 'pc1', operationId: 'a1234567-1234-4234-8234-123456789abc', cursor: 'opaque+/=' };
  const response = await read('?' + new URLSearchParams(query));
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), page);
  const [member, params] = receipts.mock.calls[0].arguments;
  assert.deepEqual(member, { role: 'admin' });
  assert.ok(params instanceof URLSearchParams);
  assert.deepEqual(Object.fromEntries(params), query);
  expectError(await read('?cursor=expired'), 400, 'cursor-expired');
});

test('assignment HTTPS route validates origin, media, size and session after body receipt', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', id: 'm2', subject: 'admin' };
  config.members.push(admin);
  let remaining = Infinity;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return viewer;
        if (req.headers.cookie === 'test=admin' && remaining-- > 0) return admin;
        return null;
      },
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const options = { port: browserPort, ca, servername: 'console.localhost' };
  const host = `console.localhost:${browserPort}`;
  async function get(path, actor, revision) {
    const response = await exchange({ ...options, path: API + path, headers: {
      Host: host, Cookie: `test=${actor}`, ...(revision ? { 'X-Rete-Scope-Revision': revision } : {}),
    } });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  }
  const adminSession = await get('/me', 'admin');
  assert.equal(Object.hasOwn(adminSession, 'enrollmentReviewSupported'), false);
  assert.equal(Object.hasOwn(adminSession, 'onboardingReviewSupported'), false);
  const revision = adminSession.scopeRevision;
  const { device } = await get('/clients/pc1', 'admin', revision);
  const body = JSON.stringify({
    targets: [{ id: 'pc1', editVersion: device.editVersion }], changes: { group: '서울' },
  });
  const headers = {
    Host: host, Origin: config.origin, Cookie: 'test=admin',
    'Content-Type': 'application/json', 'X-Rete-Scope-Revision': revision,
  };
  expectError(await exchange({ ...options, headers, path: API + '/enrollment-reviews/pc1' }), 404, 'not-found');
  const send = (overrides = {}, data = body, path = '/assignments') =>
    exchange({ ...options, path: API + path, method: 'POST', headers: { ...headers, ...overrides } }, data);
  const operationId = 'a1234567-1234-4234-8234-123456789abc';
  const operation = { 'X-Rete-Operation-Id': operationId };
  expectError(await send({ Host: `localhost:${browserPort}` }), 403, 'forbidden');
  expectError(await send({ Origin: 'https://localhost:9443' }), 403, 'forbidden');
  expectError(await send({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await send({ 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await send({ Cookie: 'test=invalid' }), 401, 'unauthenticated');
  const viewerRevision = (await get('/me', 'viewer')).scopeRevision;
  expectError(await send({ Cookie: 'test=viewer', 'X-Rete-Scope-Revision': viewerRevision }), 403, 'forbidden');
  expectError(await send({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  for (const invalid of ['', operationId.toUpperCase(), operationId.replace('-4', '-5'),
    operationId.replace('-8', '-7'), [operationId, operationId], `${operationId}, ${operationId}`]) {
    expectError(await send({ 'X-Rete-Operation-Id': invalid }), 400, 'invalid-assignment');
  }
  expectError(await send({ 'Content-Length': 32769 }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({ 'Transfer-Encoding': 'chunked' }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({}, '{'), 400, 'invalid-assignment');
  expectError(await send({}, body, '/assignments?'), 400, 'invalid-assignment');
  expectError(await send({}, body, '/me'), 400, 'invalid-request');
  const cert = await readFile(join(dir, 'device.pem'));
  const key = await readFile(join(dir, 'device.key'));
  expectError(await exchange({ port: reportPort, ca, cert, key, method: 'POST', path: API + '/assignments' }, body),
    404, 'not-found');
  remaining = 1;
  expectError(await send(operation), 401, 'unauthenticated');
  remaining = Infinity;
  assert.equal((await get('/clients/pc1', 'admin', revision)).device.group, null);
  const accepted = await send();
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), { updated: 1 });
  expectError(await send(), 409, 'stale-assignment');

  const receiptPath = `${API}/assignment-receipts/${operationId}`;
  const scoped = { Host: host, Cookie: 'test=admin', 'X-Rete-Scope-Revision': revision };
  const receipt = (overrides = {}, path = receiptPath) =>
    exchange({ ...options, path, headers: { ...scoped, ...overrides } });
  expectError(await receipt(), 404, 'not-found');
  const latest = (await get('/clients/pc1', 'admin', revision)).device;
  const saved = await send(operation, JSON.stringify({
    targets: [{ id: 'pc1', editVersion: latest.editVersion }], changes: { group: '부산' },
  }));
  assert.equal(saved.status, 200);
  assert.deepEqual(JSON.parse(saved.body), { updated: 1 });
  expectError(await receipt({ Cookie: 'test=invalid' }), 401, 'unauthenticated');
  expectError(await receipt({ Cookie: 'test=viewer', 'X-Rete-Scope-Revision': viewerRevision }), 403, 'forbidden');
  for (const invalid of ['', 'stale', [revision, revision]]) {
    expectError(await receipt({ 'X-Rete-Scope-Revision': invalid }), 403, 'forbidden');
  }
  expectError(await receipt({}, receiptPath + '?'), 404, 'not-found');
  const received = await receipt();
  assert.equal(received.status, 200);
  assert.equal(received.headers['cache-control'], 'no-store');
  const payload = JSON.parse(received.body);
  assert.ok(Number.isFinite(Date.parse(payload.completedAt)));
  assert.deepEqual(payload, {
    operationId, completedAt: payload.completedAt, updated: 1,
    snapshotHash: '11bdf197f4d67010b7b18da0998f418299a4bad11cf55fd2c3b7c3b878a2c385',
    targets: [{ id: 'pc1', generation: config.devices[0].generation, outcome: 'updated' }],
  });
});

test('report control HTTPS POST validates requests and rechecks access before dispatch', async t => {
  const { config, browserPort } = await serverFixture(t);
  const admin = { ...config.members[0], role: 'admin' };
  const revision = 'a'.repeat(64);
  const control = { id: 'pc1', generation: 1, suspended: true, revision: 'b'.repeat(64), events: [] };
  let remaining = Infinity;
  const controlReport = t.mock.fn((_member, id, body) => {
    if (id !== control.id) throw Object.assign(new Error(), { status: 404 });
    if (body.revision !== revision) throw Object.assign(new Error(), { status: 409, code: 'stale-control' });
    return control;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return config.members[0];
        if (req.headers.cookie === 'test=admin' && remaining-- > 0) return admin;
        return null;
      },
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'scope', permissions: { organization: member === admin } }),
      controlReport,
      close() {},
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/report-controls/pc1';
  const action = { action: 'suspend', revision };
  const send = (headers = {}, data = JSON.stringify(action), url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method: 'POST',
    headers: {
      Host: `console.localhost:${browserPort}`, Origin: config.origin, Cookie: 'test=admin',
      'Content-Type': 'application/json', 'X-Rete-Scope-Revision': 'scope', ...headers,
    },
  }, data);

  expectError(await send({ Host: `localhost:${browserPort}` }), 403, 'forbidden');
  expectError(await send({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await send({ Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await send({ 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await send({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  expectError(await send({ 'Content-Length': 4097 }, ' '.repeat(4097)), 413, 'body-too-large');
  expectError(await send({ 'Transfer-Encoding': 'chunked' }, ' '.repeat(4097)), 413, 'body-too-large');
  expectError(await send({}, undefined, path + '?'), 400, 'invalid-control');
  expectError(await send({}, undefined, API + '/report-controls/%70c1'), 404, 'not-found');
  for (const data of ['{', JSON.stringify({ ...action, id: 'pc1' }),
    JSON.stringify({ ...action, actor: 'm1' }), JSON.stringify({ ...action, action: 'pause' }),
    JSON.stringify({ ...action, revision: revision.toUpperCase() })]) {
    expectError(await send({}, data), 400, 'invalid-control');
  }
  remaining = 1;
  expectError(await send(), 401, 'unauthenticated');
  assert.equal(controlReport.mock.callCount(), 0);
  remaining = Infinity;
  const accepted = await send();
  assert.equal(accepted.status, 200);
  assert.deepEqual(JSON.parse(accepted.body), control);
  assert.deepEqual(controlReport.mock.calls[0].arguments, [admin, 'pc1', action]);
  expectError(await send({}, undefined, API + '/report-controls/absent'), 404, 'not-found');
  expectError(await send({}, JSON.stringify({ ...action, revision: '0'.repeat(64) })), 409, 'stale-control');
});

test('report watches enforce the browser admin scope and dispatch exact GET and POST commands', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin' };
  const view = { id: 'pc1', generation: 1, revision: 'a'.repeat(64), watch: null };
  const start = { action: 'start', operationId: 'ab000000-0000-4000-8000-000000000000', revision: view.revision };
  const attemptsHeader = { 'X-Rete-Watch-Attempts': '1' };
  const attemptsView = { ...view, attempts: [], asOf: '2026-12-27T00:00:00.000Z' };
  let scopeReads = 0;
  let revokeAfterRead = false;
  let attemptsUnavailable = false;
  const reportWatch = t.mock.fn((_member, id, body, includeAttempts) => {
    if (id !== view.id) throw Object.assign(new Error(), { status: 404 });
    if (includeAttempts) {
      if (attemptsUnavailable) throw new Error('watch attempts unavailable');
      return attemptsView;
    }
    if (!body) return view;
    if (body.revision !== view.revision) throw Object.assign(new Error(), { status: 409, code: 'stale-watch' });
    const cancelled = body.action === 'cancel';
    return { ...view, watch: {
      operationId: body.operationId, state: cancelled ? 'cancelled' : 'waiting',
      startedAt: '2026-12-27T00:00:00.000Z', expiresAt: '2026-12-27T00:15:00.000Z',
      finishedAt: cancelled ? '2026-12-27T00:01:00.000Z' : null, sequence: null, canCancel: !cancelled,
    } };
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: revokeAfterRead && ++scopeReads > 1 ? 'new-scope' : 'scope',
        permissions: { organization: member === admin },
      }),
      reportWatch,
      close() {},
    }),
  });
  t.after(() => server.close());
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const path = API + '/report-watches/pc1';
  const send = (method, headers = {}, data, url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin', 'X-Rete-Scope-Revision': 'scope',
      ...(method === 'POST' && { Origin: config.origin, 'Content-Type': 'application/json' }), ...headers,
    },
  }, data);
  const encoded = JSON.stringify(start);
  for (const [method, data] of [['GET', undefined], ['POST', encoded]]) {
    expectError(await send(method, { Cookie: '' }, data), 401, 'unauthenticated');
    expectError(await send(method, { Cookie: 'test=viewer' }, data), 403, 'forbidden');
    expectError(await send(method, { 'X-Rete-Scope-Revision': '' }, data), 403, 'forbidden');
    expectError(await send(method, { 'X-Rete-Scope-Revision': ['scope', 'scope'] }, data), 403, 'forbidden');
    expectError(await send(method, { Authorization: 'Bearer ' + 'a'.repeat(64) }, data), 401, 'unauthenticated');
    expectError(await send(method, {}, data, path + '?'), 400, 'invalid-watch');
    expectError(await exchange({ port: reportPort, ca, cert, key, path, method }, data), 404, 'not-found');
  }
  expectError(await send('GET', { 'Content-Length': 1 }, 'x'), 400, 'invalid-watch');
  for (const value of ['', '0', '01', 'true', '1, 1', ['1', '1']]) {
    const headers = { 'X-Rete-Watch-Attempts': value };
    expectError(await send('GET', headers), 400, 'invalid-watch');
    expectError(await send('POST', headers, encoded), 400, 'invalid-watch');
  }
  expectError(await send('POST', attemptsHeader, encoded), 400, 'invalid-watch');
  expectError(await send('GET', attemptsHeader, undefined, path + '?'), 400, 'invalid-watch');
  expectError(await send('GET', { ...attemptsHeader, 'Content-Length': 1 }, 'x'), 400, 'invalid-watch');
  expectError(await send('GET', { ...attemptsHeader, Cookie: '' }), 401, 'unauthenticated');
  expectError(await send('GET', { ...attemptsHeader, Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await send('GET', { ...attemptsHeader, 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await exchange({ port: reportPort, ca, cert, key, path, headers: attemptsHeader }), 404, 'not-found');
  expectError(await send('GET', {}, undefined, API + '/report-watches/%70c1'), 404, 'not-found');
  expectError(await send('POST', { Origin: 'https://localhost:9443' }, encoded), 403, 'forbidden');
  expectError(await send('POST', { Origin: [config.origin, config.origin] }, encoded), 403, 'forbidden');
  expectError(await send('POST', { 'Content-Type': 'text/plain' }, encoded), 415, 'unsupported-media-type');
  expectError(await send('POST', { 'Content-Length': 4097 }, ' '.repeat(4097)), 413, 'body-too-large');
  expectError(await send('POST', { 'Transfer-Encoding': 'chunked' }, ' '.repeat(4097)), 413, 'body-too-large');
  for (const data of ['{', JSON.stringify({ ...start, actor: 'other' }),
    JSON.stringify({ ...start, action: 'pause' }), JSON.stringify({ ...start, revision: 'scope' }),
    JSON.stringify({ ...start, operationId: start.operationId.toUpperCase() }),
    JSON.stringify({ ...start, operationId: start.operationId + '\n' }),
    JSON.stringify({ ...start, operationId: start.operationId.replace('-4', '-5') })]) {
    expectError(await send('POST', {}, data), 400, 'invalid-watch');
  }
  revokeAfterRead = true;
  expectError(await send('POST', {}, encoded), 403, 'forbidden');
  assert.equal(scopeReads, 2);
  assert.equal(reportWatch.mock.callCount(), 0);

  revokeAfterRead = false;
  const read = await send('GET');
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.body), view);
  const attemptsRead = await send('GET', attemptsHeader);
  assert.equal(attemptsRead.status, 200);
  assert.deepEqual(JSON.parse(attemptsRead.body), attemptsView);
  attemptsUnavailable = true;
  expectError(await send('GET', attemptsHeader), 503, 'unavailable');
  const cancel = { ...start, action: 'cancel' };
  for (const command of [start, cancel]) {
    const written = await send('POST', {}, JSON.stringify(command));
    assert.equal(written.status, 200);
    assert.deepEqual(JSON.parse(written.body), reportWatch.mock.calls.at(-1).result);
  }
  const stale = { ...start, revision: '0'.repeat(64) };
  expectError(await send('POST', {}, JSON.stringify(stale)), 409, 'stale-watch');
  expectError(await send('GET', {}, undefined, API + '/report-watches/absent'), 404, 'not-found');
  assert.deepEqual(reportWatch.mock.calls.map(call => call.arguments), [
    [admin, 'pc1'], [admin, 'pc1', undefined, true], [admin, 'pc1', undefined, true],
    [admin, 'pc1', start], [admin, 'pc1', cancel], [admin, 'pc1', stale], [admin, 'absent'],
  ]);
});

test('enrollment reviews use browser admin scope and exact bounded commands', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', sites: [] };
  const candidate = { id: 'asset1', spkiSha256: 'a'.repeat(64) };
  config.plannedAssets = [{ id: candidate.id, name: 'Planned device', site: 's1' }];
  config.enrollmentCandidates = [candidate];
  const pending = {
    ...candidate, organizationId: config.organization.id, siteId: 's1',
    revision: 'b'.repeat(64), state: 'pending', actor: null, changedAt: null,
  };
  const approve = { action: 'approve', revision: pending.revision, spkiSha256: candidate.spkiSha256 };
  const approved = {
    ...pending, revision: 'd'.repeat(64), state: 'approved', actor: admin.id, changedAt: '2026-12-27T00:00:00.000Z',
  };
  const revoke = { ...approve, action: 'revoke', revision: approved.revision };
  const revoked = { ...approved, revision: 'e'.repeat(64), state: 'revoked', changedAt: '2026-12-27T00:01:00.000Z' };
  const enrollmentReview = t.mock.fn((_member, id, body) => {
    if (id !== candidate.id) throw Object.assign(new Error(), { status: 404 });
    if (!body) return pending;
    if (body.spkiSha256 !== candidate.spkiSha256) {
      throw Object.assign(new Error(), { status: 409, code: 'stale-enrollment-review' });
    }
    return body.action === 'revoke' ? revoked : approved;
  });
  let scopeReads = 0;
  let changeScope = false;
  const sessionRevision = 'a'.repeat(32);
  const sessionHeader = 'X-Rete-Session-Revision';
  let currentSession = sessionRevision;
  let rotateAfterBody = false;
  const sessionChecks = [];
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ({ admin, viewer })[req.headers.cookie] ?? null,
      sessionRevision(req) {
        sessionChecks.push(req.readableEnded);
        return rotateAfterBody && req.readableEnded ? 'b'.repeat(32) : currentSession;
      },
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: changeScope && ++scopeReads > 1 ? 'changed' : 'scope',
        permissions: { organization: member === admin },
      }),
      enrollmentReview,
      close() {},
    }),
  });
  t.after(() => server.close());
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const path = API + '/enrollment-reviews/' + candidate.id;
  const send = (method, { [sessionHeader]: session = sessionRevision, ...headers } = {}, data, url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'admin', 'X-Rete-Scope-Revision': 'scope',
      ...(method === 'POST' && { Origin: config.origin, 'Content-Type': 'application/json' }), ...headers,
      ...(method === 'POST' && session !== null && { [sessionHeader]: session }),
    },
  }, data);
  const encoded = JSON.stringify(approve);
  for (const [method, body] of [['GET', undefined], ['POST', encoded]]) {
    expectError(await send(method, { Cookie: '' }, body), 401, 'unauthenticated');
    expectError(await send(method, { Cookie: 'viewer' }, body), 403, 'forbidden');
    expectError(await send(method, { 'X-Rete-Scope-Revision': 'previous' }, body), 403, 'forbidden');
    expectError(await send(method, { Authorization: 'Bearer ' + 'c'.repeat(64) }, body), 401, 'unauthenticated');
    expectError(await send(method, {}, body, path + '?'), 400, 'invalid-enrollment-review');
    expectError(await exchange({ port: reportPort, ca, cert, key, path, method }, body), 404, 'not-found');
  }
  expectError(await send('GET', { 'Content-Length': 1 }, 'x'), 400, 'invalid-enrollment-review');
  expectError(await send('POST', { Origin: 'https://localhost:9443' }, encoded), 403, 'forbidden');
  expectError(await send('POST', { Origin: [config.origin, config.origin] }, encoded), 403, 'forbidden');
  expectError(await send('POST', { 'Content-Type': 'text/plain' }, encoded), 415, 'unsupported-media-type');
  expectError(await send('POST', { 'Content-Length': BODY_LIMIT + 1 }, ' '.repeat(BODY_LIMIT + 1)), 413, 'body-too-large');
  expectError(await send('POST', { 'Transfer-Encoding': 'chunked' }, ' '.repeat(BODY_LIMIT + 1)), 413, 'body-too-large');
  for (const body of ['{', JSON.stringify({ ...approve, actor: 'other' }),
    JSON.stringify({ ...approve, action: 'register' }), JSON.stringify({ ...approve, revision: 'scope' }),
    JSON.stringify({ ...approve, spkiSha256: approve.spkiSha256.toUpperCase() }),
    JSON.stringify({ ...approve, spkiSha256: approve.spkiSha256 + '\n' })]) {
    expectError(await send('POST', {}, body), 400, 'invalid-enrollment-review');
  }
  changeScope = true;
  expectError(await send('POST', {}, encoded), 403, 'forbidden');
  assert.equal(scopeReads, 2);
  assert.equal(enrollmentReview.mock.callCount(), 0);

  changeScope = false;

  for (const value of [null, [sessionRevision, sessionRevision], sessionRevision.toUpperCase(),
    'g'.repeat(32), sessionRevision.slice(1), sessionRevision + '0']) {
    expectError(await send('POST', { [sessionHeader]: value }, encoded), 400, 'invalid-query');
  }
  currentSession = null;
  expectError(await send('POST', {}, encoded), 401, 'unauthenticated');
  // The administrator and scope stay the same when the session changes.
  sessionChecks.length = 0;
  currentSession = 'b'.repeat(32);
  expectError(await send('POST', {}, encoded), 409, 'stale-session');
  assert.deepEqual(sessionChecks, [false]);

  sessionChecks.length = 0;
  currentSession = sessionRevision;
  rotateAfterBody = true;
  expectError(await send('POST', {}, encoded), 409, 'stale-session');
  assert.deepEqual(sessionChecks, [false, true]);
  rotateAfterBody = false;
  assert.equal(enrollmentReview.mock.callCount(), 0);

  currentSession = null;
  const read = await send('GET');
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.body), pending);
  currentSession = sessionRevision;
  const written = await send('POST', {}, encoded.padEnd(BODY_LIMIT));
  assert.equal(written.status, 200);
  assert.deepEqual(JSON.parse(written.body), approved);
  const withdrawn = await send('POST', {}, JSON.stringify(revoke));
  assert.equal(withdrawn.status, 200);
  assert.deepEqual(JSON.parse(withdrawn.body), revoked);
  const mismatch = { ...approve, spkiSha256: '0'.repeat(64) };
  expectError(await send('POST', {}, JSON.stringify(mismatch)), 409, 'stale-enrollment-review');
  expectError(await send('GET', {}, undefined, API + '/enrollment-reviews/unknown'), 404, 'not-found');
  assert.deepEqual(enrollmentReview.mock.calls.map(call => call.arguments), [
    [admin, candidate.id], [admin, candidate.id, approve], [admin, candidate.id, revoke],
    [admin, candidate.id, mismatch], [admin, 'unknown'],
  ]);
});

test('enrollment exceptions use browser admin scope and exact bounded commands', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', sites: [] };
  const id = 'planned1';
  config.plannedAssets = [{ id, name: 'Planned device', site: 's1' }];
  const empty = {
    scopeRevision: 'scope', id, siteId: 's1', revision: 'a'.repeat(64),
    reason: null, retry: null, ownerId: null, changedAt: null,
  };
  const save = { revision: empty.revision, reason: 'network', retry: 'ready' };
  const saved = {
    ...empty, revision: 'b'.repeat(64), reason: save.reason, retry: save.retry,
    ownerId: admin.id, changedAt: '2026-12-28T00:00:00.000Z',
  };
  const clear = { revision: saved.revision, reason: null, retry: null };
  const cleared = { ...empty, revision: 'c'.repeat(64) };
  let current = empty;
  const enrollmentException = t.mock.fn((_member, assetId, body) => {
    if (assetId !== id) throw Object.assign(new Error(), { status: 404 });
    if (body?.reason === 'other') throw Object.assign(new Error(), {
      status: 400, code: 'invalid-enrollment-exception',
    });
    if (body?.reason === 'identity') throw new Error('synthetic storage failure');
    if (body && body.revision !== current.revision) throw Object.assign(new Error(), {
      status: 409, code: 'stale-enrollment-exception',
    });
    if (body) current = body.reason === null ? cleared : saved;
    return current;
  });
  let reads = 0;
  let onConfirm;
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => {
        if (req.headers.cookie === 'admin') return ++reads === 2 && onConfirm === 'logout' ? null : admin;
        return req.headers.cookie === 'viewer' ? viewer : null;
      },
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: reads === 2 && onConfirm === 'scope' ? 'changed' : 'scope',
        permissions: { organization: member === admin && !(reads === 2 && onConfirm === 'role') },
      }),
      enrollmentException,
      close() {},
    }),
  });
  t.after(() => server.close());
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const path = API + '/enrollment-exceptions/' + id;
  const send = (method, headers = {}, data, url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: 'console.localhost:' + browserPort, Cookie: 'admin', 'X-Rete-Scope-Revision': 'scope',
      ...(method === 'POST' && { Origin: config.origin, 'Content-Type': 'application/json' }), ...headers,
    },
  }, data);
  const encoded = JSON.stringify(save);
  const invalid = 'invalid-enrollment-exception';
  for (const [method, data] of [['GET', undefined], ['POST', encoded]]) {
    expectError(await send(method, { Cookie: '' }, data), 401, 'unauthenticated');
    expectError(await send(method, { Cookie: 'viewer' }, data), 403, 'forbidden');
    for (const revision of ['stale', ['scope', 'scope']]) {
      expectError(await send(method, { 'X-Rete-Scope-Revision': revision }, data), 403, 'forbidden');
    }
    expectError(await send(method, {}, data, path + '?'), 400, invalid);
    expectError(await send(method, {}, data, path + '/extra'), 404, 'not-found');
    expectError(await exchange({ port: reportPort, ca, cert, key, path, method }, data), 404, 'not-found');
  }
  expectError(await send('GET', { 'Content-Length': 1 }, 'x'), 400, invalid);
  for (const Origin of ['', 'https://elsewhere.invalid', [config.origin, config.origin]]) {
    expectError(await send('POST', { Origin }, encoded), 403, 'forbidden');
  }
  for (const type of ['text/plain', ['application/json', 'application/json']]) {
    expectError(await send('POST', { 'Content-Type': type }, encoded), 415, 'unsupported-media-type');
  }
  const oversized = encoded.padEnd(BODY_LIMIT + 1);
  for (const framing of [{ 'Content-Length': BODY_LIMIT + 1 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send('POST', framing, oversized), 413, 'body-too-large');
  }
  for (const body of [
    '{', 'null', Buffer.from([0xff]), encoded.replace(',"reason"', ',"\\u0072eason":null,"reason"'),
    ...[
      { ...save, ownerId: 'other' }, { ...save, description: 'note' }, { ...save, reason: null },
      { ...save, retry: null }, { ...save, reason: 'unknown' }, { ...save, retry: 'unknown' },
      { ...save, revision: 'A'.repeat(64) }, { ...save, revision: save.revision + '\n' },
    ].map(value => JSON.stringify(value)),
  ]) {
    expectError(await send('POST', {}, body), 400, invalid);
  }
  for (const [change, status, code] of [
    ['logout', 401, 'unauthenticated'], ['scope', 403, 'forbidden'], ['role', 403, 'forbidden'],
  ]) {
    reads = 0;
    onConfirm = change;
    expectError(await send('POST', {}, encoded), status, code);
    assert.equal(reads, 2);
  }
  assert.equal(enrollmentException.mock.callCount(), 0);
  onConfirm = undefined;

  for (const [body, expected] of [[undefined, empty], [save, saved], [clear, cleared]]) {
    const response = body ? await send('POST', {}, JSON.stringify(body).padEnd(BODY_LIMIT)) : await send('GET');
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), expected);
  }
  assert.deepEqual(enrollmentException.mock.calls.map(call => call.arguments), [
    [admin, id], [admin, id, save], [admin, id, clear],
  ]);
  expectError(await send('POST', {}, encoded), 409, 'stale-enrollment-exception');
  expectError(await send('GET', {}, undefined, API + '/enrollment-exceptions/missing'), 404, 'not-found');
  expectError(await send('POST', {}, JSON.stringify({ ...save, reason: 'other' })), 400, invalid);
  expectError(await send('POST', {}, JSON.stringify({ ...save, reason: 'identity' })), 503, 'unavailable');
});

test('field recoveries require current HTTPS administrator scope and exact bounded commands', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', sites: [] };
  const id = 'pc1';
  const empty = {
    scopeRevision: 'scope', id, generation: 1, controlRevision: 'a'.repeat(64),
    revision: 'b'.repeat(64), state: 'none', events: [],
  };
  const request = { controlRevision: empty.controlRevision, revision: empty.revision, action: 'request' };
  const pending = {
    ...empty, revision: 'c'.repeat(64), state: 'pending',
    events: [{ action: 'request', actorId: admin.id, recordedAt: '2026-12-28T00:00:00.000Z' }],
  };
  const confirm = { ...request, revision: pending.revision, action: 'confirm' };
  const confirmed = {
    ...pending, revision: 'd'.repeat(64), state: 'confirmed',
    events: [...pending.events, { action: 'confirm', actorId: admin.id, recordedAt: '2026-12-28T00:01:00.000Z' }],
  };
  let current = empty;
  const fieldRecovery = t.mock.fn((_member, deviceId, body) => {
    if (deviceId !== id) throw Object.assign(new Error(), { status: 404 });
    if (body === undefined) return current;
    if (body.revision !== current.revision) throw Object.assign(new Error(), {
      status: 409, code: 'stale-field-recovery',
    });
    current = body.action === 'request' ? pending : confirmed;
    return current;
  });
  let reads = 0;
  let onConfirm;
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => {
        if (req.headers.cookie === 'admin') return ++reads === 2 && onConfirm === 'logout' ? null : admin;
        return req.headers.cookie === 'viewer' ? viewer : null;
      },
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: reads === 2 && onConfirm === 'scope' ? 'changed' : 'scope',
        permissions: { organization: member === admin && !(reads === 2 && onConfirm === 'role') },
      }),
      fieldRecovery,
      close() {},
    }),
  });
  t.after(() => server.close());
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const path = API + '/field-recoveries/' + id;
  const send = (method, headers = {}, data, url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: 'console.localhost:' + browserPort, Cookie: 'admin', 'X-Rete-Scope-Revision': 'scope',
      ...(method === 'POST' && { Origin: config.origin, 'Content-Type': 'application/json' }), ...headers,
    },
  }, data);
  const encoded = JSON.stringify(request);
  const invalid = 'invalid-field-recovery';
  for (const [method, data] of [['GET', undefined], ['POST', encoded]]) {
    expectError(await send(method, { Cookie: '' }, data), 401, 'unauthenticated');
    expectError(await send(method, { Cookie: 'viewer' }, data), 403, 'forbidden');
    for (const revision of ['stale', ['scope', 'scope']]) {
      expectError(await send(method, { 'X-Rete-Scope-Revision': revision }, data), 403, 'forbidden');
    }
    expectError(await send(method, {}, data, path + '?'), 400, invalid);
    expectError(await send(method, {}, data, path + '/extra'), 404, 'not-found');
    expectError(await exchange({ port: reportPort, ca, cert, key, path, method }, data), 404, 'not-found');
  }
  expectError(await send('GET', { 'Content-Length': 1 }, 'x'), 400, invalid);
  for (const Origin of ['', 'https://elsewhere.invalid', [config.origin, config.origin]]) {
    expectError(await send('POST', { Origin }, encoded), 403, 'forbidden');
  }
  for (const type of ['text/plain', ['application/json', 'application/json']]) {
    expectError(await send('POST', { 'Content-Type': type }, encoded), 415, 'unsupported-media-type');
  }
  const oversized = encoded.padEnd(BODY_LIMIT + 1);
  for (const framing of [{ 'Content-Length': BODY_LIMIT + 1 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send('POST', framing, oversized), 413, 'body-too-large');
  }
  expectError(await send('PUT'), 404, 'not-found');
  expectError(await send('GET', {}, undefined, API + '/field-recoveries/%70c1'), 404, 'not-found');
  for (const body of [
    '{', 'null', '[]', Buffer.from([0xff]), '{"\\u0072evision":null,' + encoded.slice(1),
    ...[
      { ...request, actorId: 'other' }, { ...request, action: 'resume' },
      { ...request, controlRevision: undefined }, { ...request, revision: null },
      { ...request, controlRevision: 'A'.repeat(64) }, { ...request, revision: request.revision + '\n' },
    ].map(value => JSON.stringify(value)),
  ]) {
    expectError(await send('POST', {}, body), 400, invalid);
  }
  for (const [change, status, code] of [
    ['logout', 401, 'unauthenticated'], ['scope', 403, 'forbidden'], ['role', 403, 'forbidden'],
  ]) {
    reads = 0;
    onConfirm = change;
    expectError(await send('POST', {}, encoded), status, code);
    assert.equal(reads, 2);
  }
  assert.equal(fieldRecovery.mock.callCount(), 0);
  onConfirm = undefined;

  for (const [body, expected] of [[undefined, empty], [request, pending], [confirm, confirmed]]) {
    const response = body ? await send('POST', {}, JSON.stringify(body).padEnd(BODY_LIMIT)) : await send('GET');
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), expected);
  }
  assert.deepEqual(fieldRecovery.mock.calls.map(call => call.arguments), [
    [admin, id], [admin, id, request], [admin, id, confirm],
  ]);
  expectError(await send('POST', {}, encoded), 409, 'stale-field-recovery');
  expectError(await send('GET', {}, undefined, API + '/field-recoveries/missing'), 404, 'not-found');
});

test('enrollment exception history requires current HTTPS administrator scope and a bodyless GET', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'fixture-admin', role: 'admin', sites: [] };
  config.members.push(admin);
  const id = 'planned1';
  config.plannedAssets = [{ id, name: 'Planned device', site: 's1' }];
  const members = new Map([['test=admin', admin], ['test=viewer', viewer]]);
  const server = await startServer(config, {
    createAuth: () => ({ member: req => members.get(req.headers.cookie) ?? null }),
    createRegistry,
  });
  t.after(() => server.close());
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const route = API + '/enrollment-exception-history/';
  const detail = API + '/enrollment-exceptions/' + id;
  let revision;
  const send = ({
    path = route + id, cookie = 'test=admin', scope = revision, method = 'GET', headers, body,
  } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: cookie,
      ...(scope === null || scope === undefined ? {} : { 'X-Rete-Scope-Revision': scope }), ...headers,
    },
  }, body);
  const session = async cookie => {
    const response = await send({ path: API + '/me', cookie });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };
  const adminSession = await session('test=admin');
  const viewerSession = await session('test=viewer');
  revision = adminSession.scopeRevision;
  expectError(await send({ cookie: 'test=expired' }), 401, 'unauthenticated');
  expectError(await send({ headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
  expectError(await send({ cookie: 'test=viewer', scope: viewerSession.scopeRevision }), 403, 'forbidden');
  for (const scope of [null, 'stale', [revision, revision]]) {
    expectError(await send({ scope }), 403, 'forbidden');
  }
  expectError(await send({ method: 'POST', headers: { Origin: config.origin } }), 404, 'not-found');
  expectError(await exchange({
    port: reportPort, ca, cert, key, path: route + id, method: 'GET',
  }), 404, 'not-found');
  for (const invalid of ['', 'bad/id', 'bad%2Fid', 'a'.repeat(65)]) {
    expectError(await send({ path: route + invalid }), 404, 'not-found');
  }
  for (const query of ['?', '?site=s1']) {
    expectError(await send({ path: route + id + query }), 400, 'invalid-query');
  }
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ headers, body: '{}' }), 400, 'invalid-query');
  }
  assert.equal(adminSession.enrollmentExceptionHistorySupported, true);
  assert.equal(Object.hasOwn(viewerSession, 'enrollmentExceptionHistorySupported'), false);
  expectError(await send({ path: route + 'missing' }), 404, 'not-found');

  const original = await send({ path: detail });
  assert.equal(original.status, 200);
  const command = { revision: JSON.parse(original.body).revision, reason: 'network', retry: 'ready' };
  const saved = await send({
    path: detail, method: 'POST',
    headers: { Origin: config.origin, 'Content-Type': 'application/json' },
    body: JSON.stringify(command),
  });
  assert.equal(saved.status, 200);
  const exception = JSON.parse(saved.body);
  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(response.body), {
    scopeRevision: revision, id, siteId: 's1', revision: exception.revision, hasMore: false,
    events: [{
      action: 'save', recordedAt: exception.changedAt, reason: command.reason, retry: command.retry,
      actorId: admin.id, previousOwnerId: null,
    }],
  });
});

test('enrollment proofs use browser admin scope and exact bounded commands', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', sites: [] };
  const revision = 'a'.repeat(64);
  const nonce = 'b'.repeat(64);
  const challenge = { action: 'challenge', revision };
  const verify = {
    action: 'verify', revision, nonce,
    publicKey: Buffer.alloc(44).toString('base64url'),
    signature: Buffer.alloc(64).toString('base64url'),
  };
  const none = {
    id: 'asset1', organizationId: config.organization.id, siteId: 's1', revision,
    state: 'none', nonce: null, expiresAt: null, verifiedAt: null,
  };
  const pending = { ...none, state: 'pending', nonce, expiresAt: '2026-12-27T00:09:00.000Z' };
  const verified = { ...none, state: 'verified', verifiedAt: '2026-12-27T00:01:00.000Z' };
  const enrollmentProof = t.mock.fn((_member, id, body) => {
    if (id !== none.id) throw Object.assign(new Error(), { status: 404 });
    if (!body) return none;
    if (body.revision !== revision) {
      throw Object.assign(new Error(), { status: 409, code: 'stale-enrollment-proof' });
    }
    return body.action === 'challenge' ? pending : verified;
  });
  let scopeReads = 0;
  let changeScope = false;
  let supported = true;
  const sessionRevision = 'a'.repeat(32);
  const sessionHeader = 'X-Rete-Session-Revision';
  let currentSession = sessionRevision;
  let rotateAfterBody = false;
  const sessionChecks = [];
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ({ admin, viewer })[req.headers.cookie] ?? null,
      sessionRevision(req) {
        sessionChecks.push(req.readableEnded);
        return rotateAfterBody && req.readableEnded ? 'b'.repeat(32) : currentSession;
      },
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: changeScope && ++scopeReads > 1 ? 'changed' : 'scope',
        permissions: { organization: member === admin },
        ...(supported && member === admin && { enrollmentReviewSupported: true, enrollmentProofSupported: true }),
      }),
      enrollmentProof,
      close() {},
    }),
  });
  t.after(() => server.close());
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const path = API + '/enrollment-proofs/' + none.id;
  const send = (method, { [sessionHeader]: session = sessionRevision, ...headers } = {}, body, url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'admin', 'X-Rete-Scope-Revision': 'scope',
      ...(method === 'POST' && { Origin: config.origin, 'Content-Type': 'application/json' }), ...headers,
      ...(method === 'POST' && session !== null && { [sessionHeader]: session }),
    },
  }, body);
  const expectProofError = (response, status, code) => {
    assert.equal(response.status, status);
    assert.ok(response.body === JSON.stringify({ code }), 'unexpected proof error response');
    assert.equal(response.headers['cache-control'], 'no-store');
  };
  const expectProof = (response, expected) => {
    assert.equal(response.status, 200);
    assert.ok(isDeepStrictEqual(JSON.parse(response.body), expected), 'unexpected proof response');
  };
  const me = async headers => JSON.parse((await send('GET', headers, undefined, API + '/me')).body);
  assert.equal((await me()).enrollmentProofSupported, true);
  assert.equal(Object.hasOwn(await me({ Cookie: 'viewer' }), 'enrollmentProofSupported'), false);
  supported = false;
  assert.equal(Object.hasOwn(await me(), 'enrollmentProofSupported'), false);
  supported = true;

  const encoded = JSON.stringify(challenge);
  const invalid = 'invalid-enrollment-proof';
  for (const [method, body] of [['GET', undefined], ['POST', encoded]]) {
    expectProofError(await send(method, { Cookie: '' }, body), 401, 'unauthenticated');
    expectProofError(await send(method, { Cookie: 'viewer' }, body), 403, 'forbidden');
    expectProofError(await send(method, { 'X-Rete-Scope-Revision': 'previous' }, body), 403, 'forbidden');
    expectProofError(await send(method, { 'X-Rete-Scope-Revision': ['scope', 'scope'] }, body), 403, 'forbidden');
    expectProofError(await send(method, { Authorization: 'Bearer ' + 'c'.repeat(64) }, body), 401, 'unauthenticated');
    expectProofError(await send(method, {}, body, path + '?'), 400, invalid);
    expectProofError(await exchange({ port: reportPort, ca, cert, key, path, method }, body), 404, 'not-found');
  }
  expectProofError(await send('GET', { 'Content-Length': 1 }, 'x'), 400, invalid);
  expectProofError(await send('GET', { 'Transfer-Encoding': 'chunked' }), 400, invalid);
  expectProofError(await send('POST', { Origin: 'https://localhost:9443' }, encoded), 403, 'forbidden');
  expectProofError(await send('POST', { Origin: [config.origin, config.origin] }, encoded), 403, 'forbidden');
  expectProofError(await send('POST', { 'Content-Type': 'text/plain' }, encoded), 415, 'unsupported-media-type');
  const oversized = ' '.repeat(BODY_LIMIT + 1);
  expectProofError(await send('POST', { 'Content-Length': oversized.length }, oversized), 413, 'body-too-large');
  expectProofError(await send('POST', { 'Transfer-Encoding': 'chunked' }, oversized), 413, 'body-too-large');
  for (const command of [
    null, [], { ...challenge, nonce }, { ...challenge, revision: revision + '\n' },
    { ...verify, action: 'register' }, { ...verify, nonce: nonce.toUpperCase() },
    { ...verify, signature: undefined }, { ...verify, publicKey: verify.publicKey + '=' },
    { ...verify, publicKey: verify.publicKey.slice(0, -1) + 'B' },
    { ...verify, signature: verify.signature.slice(0, -1) },
    { ...verify, message: 'arbitrary message' }, { ...verify, privateKey: 'extra field' },
    { ...verify, url: 'https://example.invalid' },
  ]) {
    expectProofError(await send('POST', {}, JSON.stringify(command)), 400, invalid);
  }
  expectProofError(await send('POST', {}, '{'), 400, invalid);
  changeScope = true;
  expectProofError(await send('POST', {}, encoded), 403, 'forbidden');
  assert.equal(scopeReads, 2);
  changeScope = false;

  for (const value of [null, [sessionRevision, sessionRevision], sessionRevision.toUpperCase(),
    'g'.repeat(32), sessionRevision.slice(1), sessionRevision + '0']) {
    expectProofError(await send('POST', { [sessionHeader]: value }, encoded), 400, 'invalid-query');
  }
  currentSession = null;
  expectProofError(await send('POST', {}, encoded), 401, 'unauthenticated');
  // The administrator and scope stay the same when the session changes.
  sessionChecks.length = 0;
  currentSession = 'b'.repeat(32);
  expectProofError(await send('POST', {}, encoded), 409, 'stale-session');
  assert.deepEqual(sessionChecks, [false]);

  sessionChecks.length = 0;
  currentSession = sessionRevision;
  rotateAfterBody = true;
  expectProofError(await send('POST', {}, encoded), 409, 'stale-session');
  assert.deepEqual(sessionChecks, [false, true]);
  rotateAfterBody = false;
  assert.equal(enrollmentProof.mock.callCount(), 0);

  currentSession = null;
  expectProof(await send('GET'), none);
  currentSession = sessionRevision;
  expectProof(await send('POST', {}, encoded.padEnd(BODY_LIMIT)), pending);
  expectProof(await send('POST', {}, JSON.stringify(verify)), verified);
  const stale = { ...verify, revision: '0'.repeat(64) };
  expectProofError(await send('POST', {}, JSON.stringify(stale)), 409, 'stale-enrollment-proof');
  expectProofError(await send('GET', {}, undefined, API + '/enrollment-proofs/unknown'), 404, 'not-found');
  assert.ok(isDeepStrictEqual(enrollmentProof.mock.calls.map(call => call.arguments), [
    [admin, none.id], [admin, none.id, challenge], [admin, none.id, verify],
    [admin, none.id, stale], [admin, 'unknown'],
  ]), 'unexpected proof registry calls');
});

test('report certificate uses mTLS expiry and device detail preserves administrator opt-ins', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'm2', subject: 'admin', role: 'admin' };
  config.members.push(admin);
  const report = t.mock.fn(() => ({}));
  const firstReceipt = { generation: 2, sequence: 7, receivedAt: '2026-01-01T00:00:00.000Z' };
  const detail = t.mock.fn((...args) => args[8] ? { device: { firstReceipt } } : {});
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => req.headers.cookie === 'test=admin' ? admin : viewer,
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'scope', permissions: { organization: member === admin } }),
      report, detail, close() {},
    }),
  });
  t.after(() => server.close());

  const certificateHeader = 'X-Rete-Report-Certificate';
  const spoofedExpiry = '2099-01-01T00:00:00.000Z';
  const payload = { id: 'pc1', generation: 1, sequence: 1, os: 'linux', version: '1.0.0' };
  const send = (body, credentials = { cert, key }) => exchange({
    port: reportPort, ca, ...credentials, method: 'POST', path: API + '/reports',
    headers: { 'Content-Type': 'application/json', [certificateHeader]: spoofedExpiry },
  }, JSON.stringify(body));
  await assert.rejects(send(payload, {}));
  expectError(await send({ ...payload, certificateExpiresAt: spoofedExpiry }), 400, 'invalid-report');
  assert.equal(report.mock.callCount(), 0);
  assert.equal((await send(payload)).status, 200);
  const peer = new X509Certificate(cert);
  assert.equal(report.mock.callCount(), 1);
  assert.deepEqual(report.mock.calls[0].arguments, [
    peer.fingerprint256.replaceAll(':', '').toLowerCase(), payload, peer.validToDate.toISOString(),
  ]);

  const get = (headers = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: API + '/clients/pc1',
    headers: { Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      'X-Rete-Scope-Revision': 'scope', ...headers },
  });
  const firstReceiptHeader = 'X-Rete-First-Receipt';
  for (const value of ['', '0', '1, 1', ['1', '1']]) {
    expectError(await get({ [certificateHeader]: value }), 400, 'invalid-query');
    expectError(await get({ [firstReceiptHeader]: value }), 400, 'invalid-query');
  }
  expectError(await get({ Cookie: 'test=viewer', [certificateHeader]: '1' }), 403, 'forbidden');
  expectError(await get({ Cookie: 'test=viewer', [firstReceiptHeader]: '1' }), 403, 'forbidden');
  assert.equal(detail.mock.callCount(), 0);
  const observation = { 'X-Rete-Policy-Observation': '1' };
  const history = { ...observation, 'X-Rete-Policy-History': '1' };
  const desktop = { 'X-Rete-Desktop-History': '1' };
  const preflightHistory = { 'X-Rete-Preflight-History': '1' };
  const fieldReturn = { 'X-Rete-Field-Return': '1' };
  for (const [headers, flags] of [
    [{}, []], [observation, [true]], [history, [true, true]],
    [desktop, [false, false, true]],
    [{ [certificateHeader]: '1' }, [false, false, false, true]],
    [{ ...history, ...desktop, [certificateHeader]: '1' }, [true, true, true, true]],
    [preflightHistory, [false, false, false, false, true]],
    [{ ...history, ...desktop, ...preflightHistory, [certificateHeader]: '1' }, [true, true, true, true, true]],
    [fieldReturn, [false, false, false, false, false, true]],
    [{ ...history, ...desktop, ...preflightHistory, ...fieldReturn, [certificateHeader]: '1' },
      [true, true, true, true, true, true]],
    [{ [firstReceiptHeader]: '1' }, [false, false, false, false, false, false, true]],
    [{ ...history, ...desktop, ...preflightHistory, ...fieldReturn, [certificateHeader]: '1', [firstReceiptHeader]: '1' },
      [true, true, true, true, true, true, true]],
  ]) {
    const result = await get(headers);
    assert.equal(result.status, 200);
    assert.deepEqual(JSON.parse(result.body), headers[firstReceiptHeader] ? { device: { firstReceipt } } : {});
    assert.deepEqual(detail.mock.calls.at(-1).arguments, [admin, 'pc1', ...flags]);
  }
});

test('device detail HTTPS GET validates independent history opt-ins and administrator scope', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'm2', subject: 'admin', role: 'admin' };
  config.members.push(admin);
  const features = { profile: 'controller', modules: { terminal: 'available', 'core.host': 'not-applicable' } };
  const terminal = { version: 3, local: 'allow', effective: 'deny' };
  const preflight = {
    arch: 'x64', space: 'enough', requiredMiB: 512,
    session: 'wayland', capture: 'approval-required', input: 'unknown',
  };
  const build = {
    schemaVersion: 1, version: '0.9.0', os: 'linux', profile: 'agent',
    terminalExcluded: false, microphoneExcluded: true,
  };
  const { id, generation, fingerprint } = config.devices[0];
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry(options) {
      const registry = createRegistry(options);
      try {
        registry.report(fingerprint, {
          id, generation, sequence: 1, os: build.os, version: build.version, desktopBuild: build,
        });
        registry.report(fingerprint, {
          id, generation, sequence: 2, os: 'linux', version: '1.0.0',
          features, policyObservation: { terminal }, preflight,
        });
        return registry;
      } catch (error) {
        registry.close();
        throw error;
      }
    },
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const get = (suffix, headers) => exchange({
    port: browserPort, ca, servername: 'console.localhost', method: 'GET',
    path: API + suffix,
    headers: { Host: `console.localhost:${browserPort}`, ...headers },
  });
  const revisionHeader = 'X-Rete-Scope-Revision';
  const policyHeader = 'X-Rete-Policy-Observation';
  const optIn = { [policyHeader]: '1' };
  const policyHistory = { 'X-Rete-Policy-History': '1' };
  const desktopHeader = 'X-Rete-Desktop-History';
  const desktopOptIn = { [desktopHeader]: '1' };
  const preflightHeader = 'X-Rete-Preflight-History';
  const preflightOptIn = { [preflightHeader]: '1' };
  const fieldReturnHeader = 'X-Rete-Field-Return';
  const fieldReturnOptIn = { [fieldReturnHeader]: '1' };
  async function scoped(actor) {
    const headers = { Cookie: `test=${actor}` };
    const session = await get('/me', headers);
    assert.equal(session.status, 200);
    return { ...headers, [revisionHeader]: JSON.parse(session.body).scopeRevision };
  }

  const path = `/clients/${id}`;
  const adminHeaders = await scoped('admin');
  const viewerHeaders = await scoped('viewer');
  expectError(await get(path, optIn), 401, 'unauthenticated');
  expectError(await get(path, desktopOptIn), 401, 'unauthenticated');
  expectError(await get(path, preflightOptIn), 401, 'unauthenticated');
  expectError(await get(path, fieldReturnOptIn), 401, 'unauthenticated');
  expectError(await get(path, { Cookie: adminHeaders.Cookie, ...optIn }), 403, 'forbidden');
  expectError(await get(path, { Cookie: adminHeaders.Cookie, ...desktopOptIn }), 403, 'forbidden');
  const revision = adminHeaders[revisionHeader];
  for (const value of ['stale', viewerHeaders[revisionHeader], [revision, revision]]) {
    expectError(await get(path, { ...adminHeaders, ...optIn, [revisionHeader]: value }), 403, 'forbidden');
    expectError(await get(path, { ...adminHeaders, ...desktopOptIn, [revisionHeader]: value }), 403, 'forbidden');
    expectError(await get(path, { ...adminHeaders, ...preflightOptIn, [revisionHeader]: value }), 403, 'forbidden');
    expectError(await get(path, { ...adminHeaders, ...fieldReturnOptIn, [revisionHeader]: value }), 403, 'forbidden');
  }
  for (const value of ['', '0', '01', '1, 1', ['1', '1'], ['1', '0']]) {
    expectError(await get(path, { ...adminHeaders, [policyHeader]: value }), 400, 'invalid-query');
    expectError(await get(path, { ...adminHeaders, ...optIn, [desktopHeader]: value }), 400, 'invalid-query');
    expectError(await get(path, { ...adminHeaders, ...desktopOptIn, [preflightHeader]: value }), 400, 'invalid-query');
    expectError(await get(path, { ...adminHeaders, ...preflightOptIn, [fieldReturnHeader]: value }), 400, 'invalid-query');
  }
  const viewerResponse = await get(path, viewerHeaders);
  assert.equal(viewerResponse.status, 200);
  const viewerDevice = JSON.parse(viewerResponse.body).device;
  assert.equal(Object.hasOwn(viewerDevice, 'policyEvidence'), false);
  assert.equal(Object.hasOwn(viewerDevice, 'featureHistory'), false);
  assert.equal(Object.hasOwn(viewerDevice, 'desktopHistory'), false);
  assert.equal(Object.hasOwn(viewerDevice, 'preflightHistory'), false);
  assert.equal(Object.hasOwn(viewerDevice, 'fieldReturn'), false);
  assert.deepEqual(viewerDevice.capabilities.map(({ id, reportedStatus }) => [id, reportedStatus]),
    Object.entries(features.modules));
  expectError(await get(path, { ...viewerHeaders, ...optIn }), 403, 'forbidden');
  expectError(await get(path, { ...viewerHeaders, ...desktopOptIn }), 403, 'forbidden');
  expectError(await get(path, { ...viewerHeaders, ...preflightOptIn }), 403, 'forbidden');
  expectError(await get(path, { ...viewerHeaders, ...fieldReturnOptIn }), 403, 'forbidden');
  expectError(await get(path, { ...viewerHeaders, ...optIn, ...policyHistory, ...desktopOptIn }), 403, 'forbidden');

  const ordinary = await get(path, adminHeaders);
  assert.equal(ordinary.status, 200);
  const baseline = JSON.parse(ordinary.body);
  assert.equal(Object.hasOwn(baseline.device, 'policyEvidence'), false);
  assert.equal(Object.hasOwn(baseline.device, 'desktopHistory'), false);
  assert.equal(Object.hasOwn(baseline.device, 'preflightHistory'), false);
  assert.equal(Object.hasOwn(baseline.device, 'fieldReturn'), false);
  assert.deepEqual(baseline.device.featureHistory, [{ sequence: 2, modules: features.modules }]);
  assert.deepEqual(baseline.device.recentReports, [
    { sequence: 2, receivedAt: baseline.device.lastReportAt, os: 'linux', version: '1.0.0' },
    { sequence: 1, receivedAt: baseline.device.recentReports[1].receivedAt, os: build.os, version: build.version },
  ]);
  const response = await get(path, { ...adminHeaders, ...optIn });
  assert.equal(response.status, 200);
  const detail = JSON.parse(response.body);
  for (const { device } of [baseline, detail]) {
    const { observedAt } = device.history;
    assert.equal(observedAt, new Date(observedAt).toISOString());
    assert.ok(observedAt >= device.lastReportAt && observedAt <= new Date().toISOString());
  }
  assert.deepEqual(detail, {
    ...baseline,
    device: {
      ...baseline.device,
      history: { ...baseline.device.history, observedAt: detail.device.history.observedAt },
      policyEvidence: {
        terminal: { ...terminal, receivedAt: baseline.device.lastReportAt },
        'clipboard.text-image': null,
      },
    },
  });
  expectError(await get(path, { ...adminHeaders, ...policyHistory, ...desktopOptIn }), 400, 'invalid-query');
  const policyHistoryResponse = await get(path, { ...adminHeaders, ...optIn, ...policyHistory });
  assert.equal(policyHistoryResponse.status, 200);
  const policyHistoryDevice = JSON.parse(policyHistoryResponse.body).device;
  assert.equal(Object.hasOwn(policyHistoryDevice, 'desktopHistory'), false);
  assert.deepEqual(policyHistoryDevice.policyHistory.map(({ sequence }) => sequence), [2, 1]);

  for (const [policyHeaders, policyDevice] of [
    [{}, baseline.device],
    [optIn, detail.device],
    [{ ...optIn, ...policyHistory }, policyHistoryDevice],
  ]) {
    const result = await get(path, { ...adminHeaders, ...policyHeaders, ...desktopOptIn });
    assert.equal(result.status, 200);
    const { device } = JSON.parse(result.body);
    assert.deepEqual(device, {
      ...policyDevice,
      history: { ...policyDevice.history, observedAt: device.history.observedAt },
      desktopHistory: [{ sequence: 2, build: null }, { sequence: 1, build }],
    });
  }
  const certificateOptIn = { 'X-Rete-Report-Certificate': '1' };
  const certificateResponse = await get(path, { ...adminHeaders, ...optIn, ...policyHistory,
    ...desktopOptIn, ...certificateOptIn });
  assert.equal(certificateResponse.status, 200);
  const certificateDevice = JSON.parse(certificateResponse.body).device;
  for (const [headers, expected] of [
    [{}, baseline.device],
    [{ ...optIn, ...policyHistory, ...desktopOptIn, ...certificateOptIn }, certificateDevice],
  ]) {
    const result = await get(path, { ...adminHeaders, ...headers, ...preflightOptIn });
    assert.equal(result.status, 200);
    const { device } = JSON.parse(result.body);
    assert.deepEqual(device, {
      ...expected,
      history: { ...expected.history, observedAt: device.history.observedAt },
      preflightHistory: [
        { sequence: 2, preflight: { ...preflight, receivedAt: expected.lastReportAt } },
        { sequence: 1, preflight: null },
      ],
    });
    const withFieldReturn = await get(path, { ...adminHeaders, ...headers, ...preflightOptIn, ...fieldReturnOptIn });
    assert.equal(withFieldReturn.status, 200);
    const fieldReturnDevice = JSON.parse(withFieldReturn.body).device;
    assert.deepEqual(fieldReturnDevice, {
      ...device,
      history: { ...device.history, observedAt: fieldReturnDevice.history.observedAt },
      fieldReturn: null,
    });
  }
  const list = await get('/clients', { ...adminHeaders, ...optIn, ...desktopOptIn, ...preflightOptIn, ...fieldReturnOptIn });
  assert.equal(list.status, 200);
  const { items } = JSON.parse(list.body);
  assert.deepEqual(items.map(item => item.id), [id]);
  assert.equal(Object.hasOwn(items[0], 'policyEvidence'), false);
  assert.equal(Object.hasOwn(items[0], 'featureHistory'), false);
  assert.equal(Object.hasOwn(items[0], 'desktopHistory'), false);
  assert.equal(Object.hasOwn(items[0], 'preflightHistory'), false);
  assert.equal(Object.hasOwn(items[0], 'fieldReturn'), false);
});

test('policy preview HTTPS POST checks access before and after reading bounded JSON', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin' };
  const draft = {
    module: 'terminal', organization: 'deny', group: null, device: null,
    targets: [{ id: 'pc1', editVersion: 'a'.repeat(64) }],
  };
  const preview = {
    scopeRevision: 'scope', module: 'terminal',
    items: [{
      id: 'pc1', generation: 1, groupId: null, organization: 'deny', group: null, device: null,
      proposed: 'deny', conflict: false, local: 'unknown', effective: 'unknown',
    }],
  };
  let remaining = Infinity;
  let failure;
  const previewPolicy = t.mock.fn((_member, _draft, includeObservation) => {
    if (failure) throw Object.assign(new Error(), failure);
    if (includeObservation) {
      return {
        ...preview,
        items: [{
          ...preview.items[0], local: 'allow', effective: 'deny',
          observation: { version: 1, receivedAt: '2026-01-01T00:00:00.000Z' },
        }],
      };
    }
    return preview;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return viewer;
        return req.headers.cookie === 'test=admin' && remaining-- > 0 ? admin : null;
      },
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'scope', permissions: { organization: member === admin } }),
      previewPolicy,
      close() {},
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/policy-preview';
  const send = (headers = {}, data = JSON.stringify(draft), url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method: 'POST',
    headers: {
      Host: `console.localhost:${browserPort}`, Origin: config.origin, Cookie: 'test=admin',
      'Content-Type': 'application/json', 'X-Rete-Scope-Revision': 'scope', ...headers,
    },
  }, data);
  expectError(await send({ Host: `localhost:${browserPort}` }), 403, 'forbidden');
  expectError(await send({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await send({ Cookie: 'test=viewer' }, '{'), 403, 'forbidden');
  expectError(await send({ 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await send({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  expectError(await send({ 'Content-Length': 32769 }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({ 'Transfer-Encoding': 'chunked' }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({}, '{'), 400, 'invalid-preview');
  expectError(await send({}, undefined, path + '?'), 400, 'invalid-preview');
  remaining = 1;
  expectError(await send(), 401, 'unauthenticated');
  assert.equal(previewPolicy.mock.callCount(), 0);

  remaining = Infinity;
  const result = await send({}, JSON.stringify(draft).padEnd(32768));
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), preview);
  assert.deepEqual(previewPolicy.mock.calls[0].arguments, [admin, draft]);
  const observationHeader = 'X-Rete-Policy-Observation';
  for (const value of ['', '0', '01', '1, 1', ['1', '1'], ['1', '0']]) {
    expectError(await send({ [observationHeader]: value }), 400, 'invalid-preview');
  }
  assert.equal(previewPolicy.mock.callCount(), 1);
  const optedIn = await send({ [observationHeader]: '1' });
  assert.equal(optedIn.status, 200);
  assert.deepEqual(previewPolicy.mock.calls[1].arguments, [admin, draft, true]);
  assert.deepEqual(JSON.parse(optedIn.body).items[0], {
    ...preview.items[0], local: 'allow', effective: 'deny',
    observation: { version: 1, receivedAt: '2026-01-01T00:00:00.000Z' },
  });
  for (const [status, code] of [[400, 'invalid-preview'], [404, 'not-found'], [409, 'stale-preview']]) {
    failure = { status, code };
    expectError(await send(), status, code);
  }
});

test('site review HTTPS routes require canonical IDs and scoped administrator access', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', id: 'm2' };
  const siteId = '서울/+?🏢';
  const review = {
    siteId, cause: 'report-delay', affected: 2, revision: 'a'.repeat(64),
    acknowledgedBy: null, acknowledgedAt: null, owner: null, claimedAt: null,
  };
  const history = { observedAt: '2026-12-26T23:45:00.000Z', reviewAt: null, priorityAt: null };
  const historyHeader = 'X-Rete-Review-History';
  const optIn = { [historyHeader]: '1' };
  const calls = [];
  let remaining = Infinity;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return viewer;
        if (req.headers.cookie === 'test=admin' && remaining-- > 0) return admin;
        return null;
      },
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'scope', permissions: { organization: member === admin } }),
      siteReview(member, id, includeHistory) {
        calls.push([...arguments]);
        if (id !== siteId) throw Object.assign(new Error(), { status: 404 });
        return includeHistory === true ? { ...review, history } : review;
      },
      reviewSite(member, id, body, includeHistory) {
        calls.push([...arguments]);
        if (body.revision !== review.revision) {
          throw Object.assign(new Error(), { status: 409, code: 'stale-review' });
        }
        return { ...review, revision: 'b'.repeat(64), acknowledgedBy: member.id,
          acknowledgedAt: '2026-12-27T00:00:00.000Z',
          ...(includeHistory === true ? { history: null } : {}) };
      },
      close() {},
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const prefix = API + '/site-reviews/';
  const segment = '7ISc7Jq4Lys_8J-Pog';
  const path = prefix + segment;
  const options = { port: browserPort, ca, servername: 'console.localhost' };
  const scoped = {
    Host: `console.localhost:${browserPort}`, Cookie: 'test=admin', 'X-Rete-Scope-Revision': 'scope',
  };
  const get = (url = path, headers = {}) =>
    exchange({ ...options, path: url, headers: { ...scoped, ...headers } });
  const action = { action: 'acknowledge', revision: review.revision };
  const send = (headers = {}, data = JSON.stringify(action), url = path) => exchange({
    ...options, path: url, method: 'POST',
    headers: { ...scoped, Origin: config.origin, 'Content-Type': 'application/json', ...headers },
  }, data);

  for (const invalid of ['', segment + '=', segment.slice(0, -1) + 'h', '_w', '%37' + segment.slice(1)]) {
    expectError(await get(prefix + invalid), 404, 'not-found');
  }
  expectError(await get(path + '?'), 400, 'invalid-query');
  expectError(await send({}, undefined, path + '?site=x'), 400, 'invalid-query');
  expectError(await get(path, { Cookie: 'test=invalid' }), 401, 'unauthenticated');
  expectError(await get(path, { Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await get(path, { 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  for (const value of ['', '0', '1, 1', ['1', '1']]) {
    const headers = { [historyHeader]: value };
    expectError(await get(path, headers), 400, 'invalid-query');
    expectError(await send(headers), 400, 'invalid-query');
  }
  for (const headers of [{ Cookie: 'test=viewer' }, { 'X-Rete-Scope-Revision': 'stale' }]) {
    expectError(await get(path, { ...optIn, ...headers }), 403, 'forbidden');
    expectError(await send({ ...optIn, ...headers }), 403, 'forbidden');
  }
  expectError(await send({ ...optIn, Origin: 'https://localhost:9443' }), 403, 'forbidden');
  expectError(await send({ Host: `localhost:${browserPort}` }), 403, 'forbidden');
  expectError(await send({ Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await send({ Origin: 'https://localhost:9443' }), 403, 'forbidden');
  expectError(await send({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await send({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  expectError(await send({ 'Content-Length': 4097 }, ' '.repeat(4097)), 413, 'body-too-large');
  expectError(await send({ 'Transfer-Encoding': 'chunked' }, ' '.repeat(4097)), 413, 'body-too-large');
  for (const data of ['{', JSON.stringify({ ...action, owner: 'other' }),
    JSON.stringify({ ...action, revision: review.revision + '\n' })]) {
    expectError(await send({}, data), 400, 'invalid-review');
  }
  const [cert, key] = await Promise.all([
    readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  expectError(await exchange({ port: reportPort, ca, cert, key, path }), 404, 'not-found');
  expectError(await exchange({ port: reportPort, ca, cert, key, path, method: 'POST' },
    JSON.stringify(action)), 404, 'not-found');

  remaining = 1;
  expectError(await send(optIn), 401, 'unauthenticated');
  assert.deepEqual(calls, []);
  remaining = Infinity;
  expectError(await get(prefix + 'bWlzc2luZw'), 404, 'not-found');
  const read = await get();
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.body), review);
  const written = await send();
  assert.equal(written.status, 200);
  const expectedWrite = { ...review, revision: 'b'.repeat(64), acknowledgedBy: admin.id,
    acknowledgedAt: '2026-12-27T00:00:00.000Z' };
  assert.deepEqual(JSON.parse(written.body), expectedWrite);
  const readHistory = await get(path, optIn);
  assert.equal(readHistory.status, 200);
  assert.deepEqual(JSON.parse(readHistory.body), { ...review, history });
  const writeHistory = await send(optIn);
  assert.equal(writeHistory.status, 200);
  assert.deepEqual(JSON.parse(writeHistory.body), { ...expectedWrite, history: null });
  const stale = { ...action, revision: '0'.repeat(64) };
  expectError(await send({}, JSON.stringify(stale)), 409, 'stale-review');
  assert.deepEqual(calls, [
    [admin, 'missing'], [admin, siteId], [admin, siteId, action],
    [admin, siteId, true], [admin, siteId, action, true], [admin, siteId, stale],
  ]);
});

test('report watch audit HTTPS route authorizes and delegates unmodified query parameters', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const [ca, cert, key] = await Promise.all([
    readFile(config.tls.deviceCa), readFile(join(dir, 'device.pem')), readFile(join(dir, 'device.key')),
  ]);
  const page = {
    scopeRevision: 'current', id: 'pc1', generation: 1, revision: 'a'.repeat(64),
    total: 0, items: [], nextCursor: null,
  };
  const reportWatchAudit = t.mock.fn((_member, id, params) => {
    if (id !== 'pc1') throw Object.assign(new Error(), { status: 404 });
    if (params.has('unknown')) throw Object.assign(new Error(), { status: 400, code: 'invalid-query' });
    if (params.get('cursor') === 'old') throw Object.assign(new Error(), { status: 400, code: 'cursor-expired' });
    if (params.get('cursor') === 'audit-failure') throw new Error('access audit failed');
    return page;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ['admin', 'viewer'].includes(req.headers.cookie) ? { role: req.headers.cookie } : null,
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: 'current', permissions: { organization: member.role === 'admin' } }),
      reportWatchAudit,
      close() {},
    }),
  });
  t.after(() => server.close());

  const prefix = API + '/report-watch-audit/';
  const read = (suffix = 'pc1', {
    cookie = 'admin', revision = 'current', method = 'GET', headers = {}, body,
  } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', method, path: prefix + suffix,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: cookie,
      ...(revision !== null && { 'X-Rete-Scope-Revision': revision }),
      ...headers,
    },
  }, body);

  const invalid = 'pc1?state=&%73tate=received&unknown=1';
  expectError(await read(invalid, { cookie: 'anonymous' }), 401, 'unauthenticated');
  expectError(await read(invalid, { cookie: 'viewer' }), 403, 'forbidden');
  for (const revision of [null, 'prior-session', ['current', 'current']]) {
    expectError(await read('pc1?cursor=old', { revision }), 403, 'forbidden');
  }
  expectError(await read(invalid, { headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }),
    401, 'unauthenticated');
  expectError(await read('pc1', { method: 'POST' }), 404, 'not-found');
  expectError(await read('pc1', { headers: { 'Content-Length': 2 }, body: '{}' }), 400, 'invalid-request');
  expectError(await read('%70c1'), 404, 'not-found');
  expectError(await exchange({
    port: reportPort, ca, cert, key, path: prefix + 'pc1', method: 'GET',
    headers: { Host: `127.0.0.1:${reportPort}` },
  }), 404, 'not-found');
  assert.equal(reportWatchAudit.mock.callCount(), 0);

  const filters = new URLSearchParams({
    operationId: '01234567-89ab-4def-8012-3456789abcde', state: 'received', cursor: 'opaque+/=',
  });
  const response = await read('pc1?' + filters);
  assert.equal(response.status, 200);
  assert.deepEqual(JSON.parse(response.body), page);
  const [member, id, params] = reportWatchAudit.mock.calls[0].arguments;
  assert.deepEqual(member, { role: 'admin' });
  assert.equal(id, 'pc1');
  assert.ok(params instanceof URLSearchParams);
  assert.deepEqual([...params], [...filters]);
  expectError(await read(invalid), 400, 'invalid-query');
  assert.deepEqual([...reportWatchAudit.mock.calls[1].arguments[2]], [
    ['state', ''], ['state', 'received'], ['unknown', '1'],
  ]);
  expectError(await read('pc1?cursor=old'), 400, 'cursor-expired');
  expectError(await read('absent'), 404, 'not-found');
  expectError(await read('pc1?cursor=audit-failure'), 503, 'unavailable');
  assert.equal(reportWatchAudit.mock.callCount(), 5);
});

test('bulk preflight HTTPS POST protects the full bounded request', async t => {
  const { config, browserPort } = await serverFixture(t);
  const admin = { ...config.members[0], role: 'admin' };
  const viewer = config.members[0];
  const target = { id: 'pc1', editVersion: 'a'.repeat(64) };
  const body = { targets: [target] };
  const preview = {
    scopeRevision: 'scope', asOf: '2026-12-27T00:00:00.000Z',
    items: [{ id: 'pc1', generation: 1, os: 'unknown', status: 'never', preflight: null }],
  };
  const withEvidence = {
    ...preview,
    items: [{
      ...preview.items[0],
      versionEvidence: { source: 'unreported', version: null, target: null, state: 'unknown', receivedAt: null },
    }],
  };
  const evidenceHeader = { 'X-Rete-Version-Evidence': '1' };
  let remaining = Infinity;
  let revision = () => 'scope';
  let failure;
  const previewPreflight = t.mock.fn((_member, _body, includeVersionEvidence) => {
    if (failure) throw Object.assign(new Error(), failure);
    return includeVersionEvidence ? withEvidence : preview;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return viewer;
        return req.headers.cookie === 'test=admin' && remaining-- > 0 ? admin : null;
      },
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision: revision(), permissions: { organization: member === admin } }),
      previewPreflight,
      close() {},
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/preflight-preview';
  const send = (headers = {}, data = JSON.stringify(body), url = path) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method: 'POST',
    headers: {
      Host: `console.localhost:${browserPort}`, Origin: config.origin, Cookie: 'test=admin',
      'Content-Type': 'application/json', 'X-Rete-Scope-Revision': 'scope', ...headers,
    },
  }, data);

  expectError(await send({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await send({ Cookie: 'test=viewer' }, '{'), 403, 'forbidden');
  expectError(await send({ 'X-Rete-Scope-Revision': ['scope', 'scope'] }), 403, 'forbidden');
  expectError(await send({}, undefined, path + '?'), 400, 'invalid-preflight-preview');
  expectError(await send({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  expectError(await send({ 'Content-Length': 32769 }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({ 'Transfer-Encoding': 'chunked' }, ' '.repeat(32769)), 413, 'body-too-large');
  const targets = Array.from({ length: 121 }, (_, id) => ({ ...target, id: String(id) }));
  for (const invalid of [
    '{', 'null', '{}', JSON.stringify({ ...body, extra: true }),
    ...[[], [target, target], [{ ...target, name: 'extra' }], [{ ...target, id: '/' }],
      [{ ...target, editVersion: 'bad' }],
      targets,
    ].map(targets => JSON.stringify({ targets })),
  ]) {
    expectError(await send({}, invalid), 400, 'invalid-preflight-preview');
  }

  for (const value of ['', '0', 'true', '01', '1, 1', ['1', '1'], ['1', '']]) {
    expectError(await send({ 'X-Rete-Version-Evidence': value }), 400, 'invalid-preflight-preview');
  }
  expectError(await send({ ...evidenceHeader, Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await send(evidenceHeader, JSON.stringify({ ...body, includeVersionEvidence: true })),
    400, 'invalid-preflight-preview');

  remaining = 1;
  expectError(await send({}, '{'), 401, 'unauthenticated');
  remaining = Infinity;
  let scopeChecks = 0;
  revision = () => scopeChecks++ === 0 ? 'scope' : 'changed';
  expectError(await send(), 403, 'forbidden');
  assert.equal(previewPreflight.mock.callCount(), 0);

  revision = () => 'scope';
  const fullBody = { targets: targets.slice(0, 120) };
  const result = await send({}, JSON.stringify(fullBody).padEnd(32768));
  assert.equal(result.status, 200);
  assert.deepEqual(JSON.parse(result.body), preview);
  assert.deepEqual(previewPreflight.mock.calls[0].arguments, [admin, fullBody]);
  const optedIn = await send(evidenceHeader);
  assert.equal(optedIn.status, 200);
  assert.deepEqual(JSON.parse(optedIn.body), withEvidence);
  assert.deepEqual(previewPreflight.mock.calls[1].arguments, [admin, body, true]);
  for (const [status, code] of [[404, 'not-found'], [409, 'stale-preflight-preview']]) {
    failure = { status, code };
    expectError(await send(), status, code);
  }
  failure = { status: 409, code: 'unexpected' };
  expectError(await send(), 503, 'unavailable');
});

test('report watch batch HTTPS routes protect start, retry and lookup', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin' };
  const operationId = 'abcdefab-1234-4000-8000-000000000001';
  const target = { id: 'pc1', editVersion: 'a'.repeat(64) };
  const body = { operationId, targets: [target] };
  const path = API + '/report-watch-batches';
  const detail = path + '/' + operationId;
  const retryPath = detail + '/retries';
  const retryTarget = {
    id: 'pc1', generation: 1, watchId: 'abcdefab-1234-4000-8000-000000000002',
    state: 'expired', status: 'never-reported', lastSequence: null,
  };
  const retryBody = {
    operationId: 'abcdefab-1234-4000-8000-000000000003', snapshotHash: 'b'.repeat(64),
    asOf: '2026-12-27T00:00:00.000Z', targets: [retryTarget],
  };
  let revision = 'scope';
  let remaining = Infinity;
  let changeScope = false;
  let failure;
  const result = () => {
    if (failure) throw Object.assign(new Error(), failure);
    return {
      scopeRevision: revision, operationId, startedAt: '2026-12-27T00:00:00.000Z',
      snapshotHash: 'b'.repeat(64),
      items: [{ id: 'pc1', generation: 1, state: 'busy', watchId: null, finishedAt: null, sequence: null }],
    };
  };
  const startWatchBatch = t.mock.fn(result);
  const retryResult = () => ({
    ...result(), operationId: retryBody.operationId,
    items: [{ ...result().items[0], state: 'waiting', watchId: 'abcdefab-1234-4000-8000-000000000004' }],
  });
  const retryWatchBatch = t.mock.fn(retryResult);
  const followUpResult = () => ({
    ...result(),
    asOf: '2026-12-27T00:00:00.000Z',
    followUp: [{ id: 'pc1', lastReportAt: null, lastSequence: null }],
  });
  const buildsResult = () => ({
    ...followUpResult(),
    builds: [{ id: 'pc1', build: null }],
  });
  const versionsResult = () => ({
    ...followUpResult(),
    versions: [{ id: 'pc1', baselineSequence: null, baseline: null, latest: null }],
  });
  const linksResult = () => ({ ...result(), links: { parent: null, children: [] } });
  const watchBatch = t.mock.fn((_member, _id, _attempts, _followUp, includeBuilds, includeLinks, includeVersions) => {
    if (includeVersions) return versionsResult();
    if (includeLinks) return linksResult();
    return includeBuilds ? buildsResult() : result();
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return viewer;
        return req.headers.cookie === 'test=admin' && remaining-- > 0 ? admin : null;
      },
    }),
    createRegistry: () => ({
      me: member => ({
        scopeRevision: changeScope && remaining === 0 ? 'changed' : revision,
        permissions: { organization: member === admin },
      }),
      startWatchBatch, retryWatchBatch, watchBatch, close() {},
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const send = (method, url, headers, data) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      'X-Rete-Scope-Revision': revision, ...headers,
    },
  }, data);
  const post = (headers = {}, data = JSON.stringify(body), url = path) => send('POST', url, {
    Origin: config.origin, 'Content-Type': 'application/json', ...headers,
  }, data);
  const retry = (headers = {}, data = JSON.stringify(retryBody), url = retryPath) => post(headers, data, url);
  const get = (headers, url = detail, data) => send('GET', url, headers, data);
  const buildsHeader = { 'X-Rete-Watch-Builds': '1' };
  const attemptsHeader = { 'X-Rete-Watch-Attempts': '1' };
  const followUpHeader = { 'X-Rete-Watch-Follow-Up': '1' };
  const linksHeader = { 'X-Rete-Watch-Links': '1' };
  const versionsHeader = { 'X-Rete-Watch-Versions': '1' };
  const getLinks = (headers, url, data) => get({ ...linksHeader, ...headers }, url, data);
  const getVersions = (headers, url, data) => get({ ...versionsHeader, ...headers }, url, data);

  expectError(await send('GET', path), 404, 'not-found');
  expectError(await post({}, undefined, detail), 404, 'not-found');
  expectError(await send('DELETE', detail), 404, 'not-found');
  expectError(await get({}, path + '/' + operationId.toUpperCase()), 404, 'not-found');
  expectError(await get({}, detail + '/extra'), 404, 'not-found');
  expectError(await get({}, retryPath), 404, 'not-found');
  expectError(await retry({}, undefined, retryPath + '/extra'), 404, 'not-found');
  for (const request of [get, getLinks, getVersions, post, retry]) {
    expectError(await request({ Cookie: 'test=missing' }), 401, 'unauthenticated');
    expectError(await request({ Authorization: `Bearer ${'0'.repeat(64)}` }), 401, 'unauthenticated');
    expectError(await request({ Cookie: 'test=viewer' }), 403, 'forbidden');
    expectError(await request({ 'X-Rete-Scope-Revision': ['scope', 'scope'] }), 403, 'forbidden');
    expectError(await request({ 'X-Rete-Scope-Revision': 'old-scope' }), 403, 'forbidden');
  }
  expectError(await post({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await post({ Origin: 'https://other.localhost' }), 403, 'forbidden');
  expectError(await post({}, undefined, path + '?'), 400, 'invalid-watch-batch');
  expectError(await get({}, detail + '?ignored=1'), 400, 'invalid-watch-batch');
  expectError(await get({ 'Content-Length': 2 }, detail, '{}'), 400, 'invalid-watch-batch');
  expectError(await getLinks({}, detail + '?ignored=1'), 400, 'invalid-watch-batch');
  expectError(await getLinks({ 'Content-Length': 2 }, detail, '{}'), 400, 'invalid-watch-batch');
  for (const headers of [
    { 'X-Rete-Watch-Builds': '0' },
    { 'X-Rete-Watch-Builds': '' },
    { 'X-Rete-Watch-Builds': '1, 1' },
    { 'X-Rete-Watch-Builds': ['1', '1'] },
    { ...buildsHeader, ...attemptsHeader },
    { ...buildsHeader, ...followUpHeader },
    { ...buildsHeader, ...attemptsHeader, ...followUpHeader },
  ]) {
    expectError(await get(headers), 400, 'invalid-watch-batch');
  }
  expectError(await post(buildsHeader), 400, 'invalid-watch-batch');
  expectError(await post(buildsHeader, undefined, detail), 400, 'invalid-watch-batch');
  for (const value of ['0', '', '1, 1', ['1', '1']]) {
    expectError(await getLinks({ 'X-Rete-Watch-Links': value }), 400, 'invalid-watch-batch');
  }
  for (const headers of [attemptsHeader, followUpHeader, buildsHeader]) {
    expectError(await getLinks(headers), 400, 'invalid-watch-batch');
  }
  expectError(await post(linksHeader), 400, 'invalid-watch-batch');
  expectError(await post(linksHeader, undefined, detail), 400, 'invalid-watch-batch');
  expectError(await getVersions({}, detail + '?ignored=1'), 400, 'invalid-watch-batch');
  expectError(await getVersions({ 'Content-Length': 2 }, detail, '{}'), 400, 'invalid-watch-batch');
  for (const value of ['0', '', '1, 1', ['1', '1']]) {
    expectError(await getVersions({ 'X-Rete-Watch-Versions': value }), 400, 'invalid-watch-batch');
  }
  for (const headers of [attemptsHeader, followUpHeader, buildsHeader, linksHeader]) {
    expectError(await getVersions(headers), 400, 'invalid-watch-batch');
  }
  expectError(await post(versionsHeader), 400, 'invalid-watch-batch');
  expectError(await post(versionsHeader, undefined, detail), 400, 'invalid-watch-batch');
  expectError(await get({ ...buildsHeader, Cookie: 'test=missing' }), 401, 'unauthenticated');
  expectError(await get({ ...buildsHeader, Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await get({ ...buildsHeader, 'X-Rete-Scope-Revision': 'old-scope' }), 403, 'forbidden');
  expectError(await post({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  const oversized = ' '.repeat(32769);
  expectError(await post({ 'Content-Length': 32769 }, oversized), 413, 'body-too-large');
  expectError(await post({ 'Transfer-Encoding': 'chunked' }, oversized), 413, 'body-too-large');
  for (const invalid of [
    '{', 'null', '{}',
    ...[{ ...body, extra: true }, { ...body, operationId: operationId.toUpperCase() },
      ...[[], [target, target], [{ ...target, extra: true }], [{ ...target, id: '/' }],
        [{ ...target, editVersion: 'bad' }],
        Array.from({ length: 101 }, (_, id) => ({ ...target, id: String(id) })),
      ].map(targets => ({ ...body, targets })),
    ].map(value => JSON.stringify(value)),
  ]) {
    expectError(await post({}, invalid), 400, 'invalid-watch-batch');
  }

  expectError(await retry({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await retry({ Origin: 'https://other.localhost' }), 403, 'forbidden');
  expectError(await retry({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  expectError(await retry({}, undefined, retryPath + '?'), 400, 'invalid-watch-batch');
  expectError(await retry({}, undefined, path + '/invalid/retries'), 400, 'invalid-watch-batch');
  for (const headers of [attemptsHeader, followUpHeader, buildsHeader, linksHeader, versionsHeader]) {
    expectError(await retry(headers), 400, 'invalid-watch-batch');
  }
  const retryOversized = ' '.repeat(65537);
  expectError(await retry({ 'Content-Length': 65537 }, retryOversized), 413, 'body-too-large');
  expectError(await retry({ 'Transfer-Encoding': 'chunked' }, retryOversized), 413, 'body-too-large');
  for (const invalid of [
    '{',
    JSON.stringify({ ...retryBody, extra: true }),
    JSON.stringify({ ...retryBody, operationId }),
    JSON.stringify({ ...retryBody, targets: [retryTarget, retryTarget] }),
    JSON.stringify({ ...retryBody, targets: [{ ...retryTarget, lastSequence: 1 }] }),
  ]) {
    expectError(await retry({}, invalid), 400, 'invalid-watch-batch');
  }

  remaining = 1;
  expectError(await post({}, '{'), 401, 'unauthenticated');
  remaining = 2;
  changeScope = true;
  expectError(await post(), 403, 'forbidden');
  changeScope = false;
  remaining = 1;
  expectError(await retry({}, '{}'), 401, 'unauthenticated');
  remaining = 2;
  changeScope = true;
  expectError(await retry(), 403, 'forbidden');
  remaining = Infinity;
  changeScope = false;
  assert.equal(startWatchBatch.mock.callCount(), 0);
  assert.equal(retryWatchBatch.mock.callCount(), 0);
  assert.equal(watchBatch.mock.callCount(), 0);

  const started = await post({}, JSON.stringify(body).padEnd(32768));
  assert.equal(started.status, 200);
  assert.deepEqual(JSON.parse(started.body), result());
  assert.deepEqual(startWatchBatch.mock.calls[0].arguments, [admin, body]);
  const retried = await retry({}, JSON.stringify(retryBody).padEnd(65536));
  assert.equal(retried.status, 200);
  assert.deepEqual(JSON.parse(retried.body), retryResult());
  assert.deepEqual(retryWatchBatch.mock.calls[0].arguments, [admin, operationId, retryBody]);

  revision = 'fresh-scope';
  const read = await get();
  assert.equal(read.status, 200);
  assert.deepEqual(JSON.parse(read.body), result());
  assert.deepEqual(watchBatch.mock.calls[0].arguments, [admin, operationId]);
  for (const [headers, args, expected] of [
    [attemptsHeader, [true], result()],
    [followUpHeader, [false, true], result()],
    [buildsHeader, [false, false, true], buildsResult()],
    [linksHeader, [false, false, false, true], linksResult()],
    [versionsHeader, [false, false, false, false, true], versionsResult()],
  ]) {
    const response = await get(headers);
    assert.equal(response.status, 200);
    assert.deepEqual(JSON.parse(response.body), expected);
    assert.deepEqual(watchBatch.mock.calls.at(-1).arguments, [admin, operationId, ...args]);
  }
  assert.equal(watchBatch.mock.callCount(), 6);

  failure = { status: 409, code: 'stale-watch-batch' };
  expectError(await post(), 409, 'stale-watch-batch');
  expectError(await retry(), 409, 'stale-watch-batch');
  failure = { status: 404 };
  expectError(await post(), 404, 'not-found');
  expectError(await retry(), 404, 'not-found');
  expectError(await get(), 404, 'not-found');
  expectError(await getLinks(), 404, 'not-found');
  expectError(await getVersions(), 404, 'not-found');
  failure = {};
  expectError(await post(), 503, 'unavailable');
  expectError(await retry(), 503, 'unavailable');
  expectError(await get(), 503, 'unavailable');
  expectError(await getLinks(), 503, 'unavailable');
  expectError(await getVersions(), 503, 'unavailable');
});

test('report watch history HTTPS route requires a browser administrator and validates GET inputs', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  config.members.push(admin);
  let started;
  let scopeRevision;
  let viewerRevision;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry(config) {
      const registry = createRegistry(config);
      const { editVersion } = registry.detail(admin, 'pc1').device;
      started = registry.startWatchBatch(admin, {
        operationId: 'abcdefab-1234-4000-8000-000000000001', targets: [{ id: 'pc1', editVersion }],
      });
      scopeRevision = registry.me(admin).scopeRevision;
      viewerRevision = registry.me(viewer).scopeRevision;
      return registry;
    },
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/report-watch-history';
  const send = ({ url = path, method = 'GET', headers, body } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      'X-Rete-Scope-Revision': scopeRevision, ...headers,
    },
  }, body);

  expectError(await send({ method: 'POST' }), 404, 'not-found');
  expectError(await send({ method: 'DELETE' }), 404, 'not-found');
  expectError(await send({ url: path + '/pc1' }), 404, 'not-found');
  expectError(await send({ headers: { Cookie: 'test=missing' } }), 401, 'unauthenticated');
  expectError(await send({ headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
  expectError(await send({ headers: { Cookie: 'test=viewer', 'X-Rete-Scope-Revision': viewerRevision } }),
    403, 'forbidden');
  expectError(await send({ headers: { 'X-Rete-Scope-Revision': 'stale' } }), 403, 'forbidden');
  expectError(await send({ headers: { 'X-Rete-Scope-Revision': [scopeRevision, scopeRevision] } }),
    403, 'forbidden');

  for (const query of ['extra=x', 'device=', 'cursor=', 'device=pc1&device=pc2', 'cursor=a&cursor=b',
    'device=pc1%0A', 'operationId=abcdefab-1234-4000-8000-000000000001']) {
    expectError(await send({ url: `${path}?${query}` }), 400, 'invalid-query');
  }
  expectError(await send({ url: path + '?cursor=malformed' }), 400, 'cursor-expired');
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ url: path + '?device=pc1', headers, body: '{}' }), 400, 'invalid-query');
  }

  const response = await send({ url: path + '?device=pc1' });
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(response.body), {
    scopeRevision, total: 1, nextCursor: null, items: [{
      operationId: started.operationId, startedAt: started.startedAt,
      targetCount: 1, snapshotHash: started.snapshotHash,
    }],
  });
});

test('service audit summary HTTPS GET requires a current administrator and fails closed', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin' };
  const path = API + '/service-audit-summary';
  const siteId = ' 서울. A+B&C ';
  const selection = new URLSearchParams({ siteId });
  const selectedPath = `${path}?${selection}`;
  const scopeRevision = 'scope';
  const summary = {
    scopeRevision,
    asOf: '2026-12-28T12:34:56.789Z',
    from: '2026-12-27T12:34:56.789Z',
    items: ['inventory:read', 'report-watches:read', 'policy-evidence:read'].map(action => ({
      action, ok: 0, denied: 0, invalidQuery: 0, cursorExpired: 0, returnedCount: 0, lastAt: null,
    })),
  };
  let auditUnavailable = false;
  const serviceAuditSummary = t.mock.fn((_member, params) => {
    if (auditUnavailable) throw new Error('synthetic audit failure');
    return params.size ? { ...summary, siteId: params.get('siteId') } : summary;
  });
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry: () => ({
      me: member => ({ scopeRevision, permissions: { organization: member === admin } }),
      serviceAuditSummary,
      close() {},
    }),
  });
  t.after(() => server.close());

  const ca = await readFile(config.tls.deviceCa);
  const read = (headers = {}, url = path, body) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      'X-Rete-Scope-Revision': scopeRevision, ...headers,
    },
  }, body);

  expectError(await read({ Cookie: 'test=missing' }), 401, 'unauthenticated');
  expectError(await read({ Authorization: `Bearer ${'a'.repeat(64)}` }), 401, 'unauthenticated');
  expectError(await read({ Cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await read({ 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await read({ 'X-Rete-Scope-Revision': [scopeRevision, scopeRevision] }), 403, 'forbidden');
  expectError(await read({}, path + '?site=s1'), 400, 'invalid-query');
  for (const query of ['siteId=', 'siteId=%20', 'siteId=s1&siteId=s1', 'siteId=s1&extra=x']) {
    expectError(await read({}, `${path}?${query}`), 400, 'invalid-query');
  }
  for (const url of [path, selectedPath]) {
    expectError(await read({ 'Content-Length': 2 }, url, '{}'), 400, 'invalid-query');
  }
  expectError(await read({ 'X-Rete-Scope-Revision': 'stale' }, selectedPath), 403, 'forbidden');
  assert.equal(serviceAuditSummary.mock.callCount(), 0);

  const response = await read();
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(response.body), summary);
  assert.deepEqual(serviceAuditSummary.mock.calls[0].arguments, [admin, new URLSearchParams()]);

  const selected = await read({}, selectedPath);
  assert.equal(selected.status, 200);
  assert.equal(selected.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(selected.body), { ...summary, siteId });
  assert.deepEqual(serviceAuditSummary.mock.calls[1].arguments, [admin, selection]);

  auditUnavailable = true;
  expectError(await read(), 503, 'unavailable');
  expectError(await read({}, selectedPath), 503, 'unavailable');
  assert.equal(serviceAuditSummary.mock.callCount(), 4);
});

test('group health HTTPS GET requires a scoped browser administrator and rejects invalid input', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  config.members.push(admin);
  config.sites.push({ id: 'empty', label: 'Empty' });
  let registry;
  let groupId;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry(config) {
      registry = createRegistry(config);
      const { editVersion } = registry.detail(admin, 'pc1').device;
      registry.assign(admin, { targets: [{ id: 'pc1', editVersion }], changes: { group: 'Private group' } });
      groupId = registry.detail(admin, 'pc1').device.group.id;
      const { id, generation, fingerprint } = config.devices[0];
      registry.report(fingerprint, { id, generation, sequence: 1, os: 'linux', version: '1.0.0',
        features: { profile: 'controller', modules: { terminal: 'policy-blocked', 'core.host': 'not-applicable' } },
        policyObservation: {
          terminal: { version: 1, local: 'allow', effective: 'deny' },
          'clipboard.text-image': { version: 2, local: 'deny', effective: 'deny' },
        },
      });
      return registry;
    },
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/group-health';
  const scopeRevision = registry.me(admin).scopeRevision;
  const send = ({ query = 'site=s1', method = 'GET', revision = scopeRevision, headers, body } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: `${path}?${query}`, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      ...(revision === null ? {} : { 'X-Rete-Scope-Revision': revision }), ...headers,
    },
  }, body);

  for (const query of ['site=s1', 'site=s1&breakdown=1', 'site=s1&policy=1',
    'site=s1&breakdown=1&policy=1', `site=s1&group=${groupId}&policy=1`]) {
    expectError(await send({ query, method: 'POST' }), 404, 'not-found');
    expectError(await send({ query, headers: { Cookie: 'test=missing' } }), 401, 'unauthenticated');
    expectError(await send({ query, headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
    expectError(await send({ query, revision: registry.me(viewer).scopeRevision, headers: { Cookie: 'test=viewer' } }),
      403, 'forbidden');
    for (const revision of [null, 'stale', [scopeRevision, scopeRevision]]) {
      expectError(await send({ query, revision }), 403, 'forbidden');
    }
    for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
      expectError(await send({ query, headers, body: '{}' }), 400, 'invalid-query');
    }
  }

  for (const query of ['', 'site=', 'site=s1%0A', 'site=s1&site=empty', 'site=s1&extra=x',
    'site=s1&group=', 'site=s1&group=abc', `site=s1&group=${groupId}&group=${groupId}`,
    'breakdown=1', 'site=s1&breakdown', 'site=s1&breakdown=0', 'site=s1&breakdown=true',
    'site=s1&breakdown=1%0A', 'site=s1&breakdown=1&breakdown=1', 'site=s1&breakdown=1&site=s1',
    'site=s1&breakdown=1&extra=x', `site=s1&group=${groupId}&breakdown=1`,
    'policy=1', 'site=s1&policy', 'site=s1&policy=', 'site=s1&policy=0', 'site=s1&policy=true',
    'site=s1&policy=1%0A', 'site=s1&policy=1&policy=1', 'site=s1&policy=1&site=s1',
    'site=s1&policy=1&extra=x', `site=s1&group=${groupId}&breakdown=1&policy=1`]) {
    expectError(await send({ query }), 400, 'invalid-query');
  }
  for (const query of ['site=missing', 'site=missing&breakdown=1', `site=empty&group=${groupId}`,
    `site=s1&group=${'b'.repeat(64)}`, 'site=missing&policy=1',
    `site=empty&group=${groupId}&policy=1`]) {
    expectError(await send({ query }), 404, 'not-found');
  }

  for (const [siteId, selectedGroup, total, includeBreakdown] of [
    ['s1', groupId, 1], ['s1', null, 1], ['empty', null, 0], ['s1', null, 1, true], ['empty', null, 0, true],
  ]) {
    const query = new URLSearchParams({ site: siteId });
    if (selectedGroup) query.set('group', selectedGroup);
    if (includeBreakdown) query.set('breakdown', '1');
    const response = await send({ query });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const result = JSON.parse(response.body);
    assert.equal(new Date(result.asOf).toISOString(), result.asOf);
    const counts = { available: 0, 'not-included': 0, 'policy-blocked': 0, 'permission-required': 0,
      'not-applicable': 0, unknown: 0 };
    const reports = { suspended: 0, outage: 0, pending: 0, never: 0, delayed: 0, longUnreported: 0, normal: total };
    const versions = { below: 0, met: 0, unknown: 0, unconfigured: total };
    const expected = {
      scopeRevision, asOf: result.asOf, siteId, groupId: selectedGroup, total, unassigned: 0,
      reports, versions,
      featureCounts: {
        terminal: { ...counts, 'policy-blocked': total },
        'clipboard.text-image': { ...counts, unknown: total },
        'core.host': { ...counts, 'not-applicable': total },
      },
      reportStates: { 'never-reported': 0, delayed: 0, 'long-unreported': 0, normal: total, pending: 0 },
    };
    if (includeBreakdown) expected.breakdown = total ? [{ groupId, total, reports, versions }] : [];
    assert.deepEqual(result, expected);

    query.set('policy', '1');
    const extended = await send({ query });
    assert.equal(extended.status, 200);
    assert.equal(extended.headers['cache-control'], 'no-store');
    const policyCounts = {
      terminal: { same: 0, different: total, unknown: 0 },
      clipboard: { same: total, different: 0, unknown: 0 },
    };
    const extendedResult = JSON.parse(extended.body);
    assert.equal(new Date(extendedResult.asOf).toISOString(), extendedResult.asOf);
    assert.deepEqual(extendedResult, {
      ...expected, asOf: extendedResult.asOf, policyCounts,
      ...(includeBreakdown && { breakdown: expected.breakdown.map(row => ({ ...row, policyCounts })) }),
    });
  }

  const sql = new DatabaseSync(config.db);
  try {
    sql.exec("UPDATE report_history SET policy_observation = '{broken'");
  } finally {
    sql.close();
  }
  for (const query of ['site=s1&policy=1', 'site=s1&breakdown=1&policy=1',
    `site=s1&group=${groupId}&policy=1`]) {
    expectError(await send({ query }), 503, 'unavailable');
  }
  const ordinary = await send({ query: 'site=s1&breakdown=1' });
  assert.equal(ordinary.status, 200);
  const result = JSON.parse(ordinary.body);
  assert.equal(Object.hasOwn(result, 'policyCounts'), false);
  assert.equal(Object.hasOwn(result.breakdown[0], 'policyCounts'), false);
});

test('group changes HTTPS GET requires a browser administrator and a persisted read audit', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  config.members.push(admin);
  config.sites.push({ id: 'empty', label: 'Empty' });
  let registry;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry(config) {
      registry = createRegistry(config);
      const { editVersion } = registry.detail(admin, 'pc1').device;
      registry.assign(admin, { targets: [{ id: 'pc1', editVersion }], changes: { group: 'Private group' } });
      return registry;
    },
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const scopeRevision = registry.me(admin).scopeRevision;
  const groupId = registry.detail(admin, 'pc1').device.group.id;
  const route = API + '/group-changes';
  const send = ({ query = 'site=s1', method = 'GET', revision = scopeRevision, headers, body } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: `${route}?${query}`, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      ...(revision === null ? {} : { 'X-Rete-Scope-Revision': revision }), ...headers,
    },
  }, body);

  expectError(await send({ method: 'POST' }), 404, 'not-found');
  expectError(await send({ headers: { Cookie: 'test=missing' } }), 401, 'unauthenticated');
  expectError(await send({ headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
  expectError(await send({ revision: registry.me(viewer).scopeRevision, headers: { Cookie: 'test=viewer' } }),
    403, 'forbidden');
  for (const revision of [null, 'stale', [scopeRevision, scopeRevision]]) {
    expectError(await send({ revision }), 403, 'forbidden');
  }
  for (const query of [
    '', 'site=', 'site=s1%0A', 'site=s1&site=empty', 'site=s1&extra=x', 'site=s1&=x',
    'site=s1&group=', 'site=s1&group=abc', `site=s1&group=${groupId}&group=${groupId}`,
    'site=s1&field=', 'site=s1&field=Group', 'site=s1&field=group&field=alias',
    'site=s1&device=', 'site=s1&device=pc%2F1', 'site=s1&device=pc1&device=pc2',
  ]) {
    expectError(await send({ query }), 400, 'invalid-query');
  }
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ headers, body: '{}' }), 400, 'invalid-query');
  }
  for (const query of ['site=missing', `site=empty&group=${groupId}&device=missing&field=owner`]) {
    expectError(await send({ query }), 404, 'not-found');
  }

  const query = `site=s1&group=${groupId}&field=group&device=pc1`;
  const response = await send({ query });
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const result = JSON.parse(response.body);
  assert.equal(new Date(result.asOf).toISOString(), result.asOf);
  const receivedAt = registry.detail(admin, 'pc1').device.history.value[0].receivedAt;
  assert.deepEqual(result, {
    scopeRevision, asOf: result.asOf, siteId: 's1', groupId, field: 'group', device: 'pc1', hasMore: false,
    items: [{ id: 'pc1', generation: 1, actorId: admin.id, receivedAt, fields: ['group'] }],
  });

  const db = new DatabaseSync(config.db);
  try {
    const audit = db.prepare('SELECT recorded_at, returned_count FROM group_changes_read_audit');
    assert.deepEqual(audit.all().map(row => ({ ...row })), [{ recorded_at: result.asOf, returned_count: 1 }]);
    db.exec(`
      CREATE TRIGGER ignore_group_changes_audit BEFORE INSERT ON group_changes_read_audit
      BEGIN SELECT RAISE(IGNORE); END
    `);
    expectError(await send({ query }), 503, 'unavailable');
    expectError(await send({ query: 'site=empty' }), 503, 'unavailable');
    assert.equal(audit.all().length, 1);

    db.exec('DROP TRIGGER ignore_group_changes_audit');
    db.prepare('UPDATE assignment_history SET fields = ?').run('["Private stored field"]');
    expectError(await send(), 503, 'unavailable');
    assert.equal(audit.all().length, 1);
  } finally {
    db.close();
  }
});

test('site review queue HTTPS GET uses the current human administrator scope and fails closed', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  config.members.push(admin);
  config.sites.push({ id: '빈 사업장', label: 'Empty site' });

  const previousRegistry = createRegistry(config);
  let previousRevision;
  try {
    previousRevision = previousRegistry.me(admin).scopeRevision;
  } finally {
    previousRegistry.close();
  }
  let queue;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry(options) {
      const registry = createRegistry(options);
      const readSession = registry.me.bind(registry);
      t.mock.method(registry, 'me', member => {
        const session = readSession(member);
        return member === admin ? { ...session, queueEscalationSupported: true } : session;
      });
      const readQueue = registry.siteReviewQueue.bind(registry);
      queue = t.mock.method(registry, 'siteReviewQueue', (...args) => {
        const page = readQueue(...args.slice(0, 3));
        if (args[3] !== true) return page;
        return {
          ...page,
          items: page.items.map(item => ({
            ...item, escalation: { since: page.asOf, level: 'observing' },
          })),
        };
      });
      return registry;
    },
  });
  t.after(() => server.close());

  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/site-review-queue';
  const send = ({ url = path, method = 'GET', revision, cookie = 'test=admin', headers, body } = {}) =>
    exchange({
      port: browserPort, ca, servername: 'console.localhost', path: url, method,
      headers: {
        Host: `console.localhost:${browserPort}`, Cookie: cookie,
        ...(revision === undefined ? {} : { 'X-Rete-Scope-Revision': revision }),
        ...headers,
      },
    }, body);
  const me = async cookie => {
    const response = await send({ url: API + '/me', cookie });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  };
  const session = await me('test=admin');
  const viewerSession = await me('test=viewer');
  const revision = session.scopeRevision;
  const changes = { 'X-Rete-Queue-Changes': '1' };
  const escalation = { 'X-Rete-Queue-Escalation': '1' };
  const shared = { ...changes, ...escalation };
  assert.equal(session.queueEscalationSupported, true);
  assert.equal(Object.hasOwn(viewerSession, 'queueEscalationSupported'), false);
  assert.notEqual(revision, previousRevision);
  expectError(await send({ revision, cookie: 'test=missing' }), 401, 'unauthenticated');
  expectError(await send({ revision, headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }),
    401, 'unauthenticated');
  expectError(await send({ revision: viewerSession.scopeRevision, cookie: 'test=viewer' }), 403, 'forbidden');
  expectError(await send({ revision, cookie: 'test=missing', headers: changes }), 401, 'unauthenticated');
  expectError(await send({ revision: viewerSession.scopeRevision, cookie: 'test=viewer', headers: changes }),
    403, 'forbidden');
  for (const value of ['', '0', 'true', '1, 1', ['1', '1']]) {
    const invalidChanges = { 'X-Rete-Queue-Changes': value };
    expectError(await send({ revision, headers: invalidChanges }), 400, 'invalid-query');
    expectError(await send({ revision, headers: { ...escalation, ...invalidChanges } }), 400, 'invalid-query');
    expectError(await send({ revision, headers: { ...changes, 'X-Rete-Queue-Escalation': value } }),
      400, 'invalid-query');
  }
  expectError(await send({ revision, headers: escalation }), 400, 'invalid-query');
  expectError(await send({ revision, cookie: 'test=missing', headers: shared }), 401, 'unauthenticated');
  expectError(await send({ revision, headers: { ...shared, Authorization: `Bearer ${'a'.repeat(64)}` } }),
    401, 'unauthenticated');
  expectError(await send({ revision: viewerSession.scopeRevision, cookie: 'test=viewer', headers: shared }),
    403, 'forbidden');
  for (const rejected of [undefined, previousRevision, [revision, revision]]) {
    expectError(await send({ revision: rejected }), 403, 'forbidden');
    expectError(await send({ revision: rejected, headers: changes }), 403, 'forbidden');
    expectError(await send({ revision: rejected, headers: shared }), 403, 'forbidden');
  }
  for (const query of ['?', '?site=s1']) {
    expectError(await send({ revision, url: path + query, headers: changes }), 400, 'invalid-query');
    expectError(await send({ revision, url: path + query, headers: shared }), 400, 'invalid-query');
  }
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ revision, headers: { ...headers, ...changes }, body: '{}' }), 400, 'invalid-query');
    expectError(await send({ revision, headers: { ...headers, ...shared }, body: '{}' }), 400, 'invalid-query');
  }
  expectError(await send({ revision, method: 'POST' }), 404, 'not-found');
  expectError(await send({ revision, method: 'POST', headers: shared }), 404, 'not-found');
  expectError(await send({ revision, url: path + '/s1' }), 404, 'not-found');
  assert.equal(queue.mock.callCount(), 0);

  const db = new DatabaseSync(config.db);
  try {
    const count = table => db.prepare(`SELECT count(*) AS total FROM ${table}`).get().total;
    const response = await send({ revision });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const page = JSON.parse(response.body);
    assert.equal(new Date(page.asOf).toISOString(), page.asOf);
    assert.deepEqual(page, {
      scopeRevision: revision, asOf: page.asOf,
      items: [{ siteId: 's1', cause: 'report-delay', affected: 1, status: 'new' }],
    });
    assert.ok(page.items.length <= session.scope.sites.length);
    const watched = await send({ revision, headers: changes });
    assert.equal(watched.status, 200);
    assert.equal(watched.headers['cache-control'], 'no-store');
    const changedPage = JSON.parse(watched.body);
    const [{ changeRevision }] = changedPage.items;
    assert.match(changeRevision, /^[0-9a-f]{64}$/);
    assert.deepEqual(changedPage, {
      ...page, asOf: changedPage.asOf, items: [{ ...page.items[0], changeRevision }],
    });
    const observed = await send({ revision, headers: shared });
    assert.equal(observed.status, 200);
    assert.equal(observed.headers['cache-control'], 'no-store');
    const observedPage = JSON.parse(observed.body);
    assert.deepEqual(observedPage, {
      ...changedPage, asOf: observedPage.asOf,
      items: [{ ...changedPage.items[0], escalation: { since: observedPage.asOf, level: 'observing' } }],
    });
    const params = new URLSearchParams();
    assert.deepEqual(queue.mock.calls.map(call => call.arguments), [
      [admin, params], [admin, params, true], [admin, params, true, true],
    ]);
    const detail = await send({ revision, url: API + '/site-reviews/' + Buffer.from('s1').toString('base64url') });
    assert.equal(detail.status, 200);
    const writeRevision = JSON.parse(detail.body).revision;
    assert.match(writeRevision, /^[0-9a-f]{64}$/);
    assert.notEqual(changeRevision, writeRevision);
    assert.equal(count('site_review'), 0);
    assert.equal(count('site_review_audit'), 0);

    db.exec('DROP TABLE site_review');
    expectError(await send({ revision }), 503, 'unavailable');
    assert.equal(count('site_review_audit'), 0);
  } finally {
    db.close();
  }
});

test('group recoveries and preflight HTTPS GET accepts Unicode scope and requires a current browser administrator', async t => {
  const { config, browserPort } = await serverFixture(t);
  const site = '서울 본사';
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  config.members.push(admin);
  config.sites.push({ id: site, label: site });
  let registry;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=admin') return admin;
        if (req.headers.cookie === 'test=viewer') return viewer;
        return null;
      },
    }),
    createRegistry(options) {
      registry = createRegistry(options);
      return registry;
    },
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const scopeRevision = registry.me(admin).scopeRevision;
  const unicode = new URLSearchParams({ site });
  const send = ({
    route = 'group-recoveries', query = unicode, method = 'GET',
    revision = scopeRevision, headers, body,
  } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: `${API}/${route}?${query}`, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      ...(revision === null ? {} : { 'X-Rete-Scope-Revision': revision }), ...headers,
    },
  }, body);

  for (const route of ['group-recoveries', 'group-preflight']) {
    expectError(await send({ route, method: 'POST' }), 404, 'not-found');
    expectError(await send({ route, headers: { Cookie: 'test=missing' } }), 401, 'unauthenticated');
    expectError(await send({ route, headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
    expectError(await send({ route, revision: registry.me(viewer).scopeRevision, headers: { Cookie: 'test=viewer' } }),
      403, 'forbidden');
    for (const revision of [null, 'stale', [scopeRevision, scopeRevision]]) {
      expectError(await send({ route, revision }), 403, 'forbidden');
    }
    for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
      expectError(await send({ route, headers, body: '{}' }), 400, 'invalid-query');
    }
  }
  for (const query of [
    '', 'site=', 'site=s1&site=s1', 'site=s1&extra=x', 'site=s1&group=',
    'site=s1&phase=', 'site=s1&phase=other', 'site=s1&phase=observing&phase=confirmed',
    'site=s1&device=', 'site=s1&device=pc%2F1', 'site=s1&device=pc1&device=pc2',
  ]) {
    expectError(await send({ query }), 400, 'invalid-query');
  }
  for (const query of ['site=missing', `${unicode}&group=${'a'.repeat(64)}&device=missing`]) {
    expectError(await send({ query }), 404, 'not-found');
  }

  for (const route of ['group-health', 'group-changes', 'group-recoveries', 'group-preflight']) {
    const response = await send({ route });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(JSON.parse(response.body).siteId, site);
  }
  const response = await send({ query: new URLSearchParams({ site, phase: 'confirmed', device: 'pc1' }) });
  assert.equal(response.status, 200);
  const result = JSON.parse(response.body);
  assert.equal(new Date(result.asOf).toISOString(), result.asOf);
  assert.deepEqual(result, {
    scopeRevision, asOf: result.asOf, from: new Date(Date.parse(result.asOf) - 86_400_000).toISOString(),
    siteId: site, groupId: null, phase: 'confirmed', device: 'pc1',
    counts: { observing: 0, confirmed: 0 }, items: [],
  });

  const route = 'group-preflight';
  for (const query of [
    '', 'site=', 'site=s1&site=s1', 'site=s1&unknown=x', 'site=s1&group=',
    'site=s1&reason=', 'site=s1&reason=other', 'site=s1&reason=clear&reason=windows',
    'site=s1&device=', 'site=s1&device=pc%2F1', 'site=s1&device=pc1&device=pc2',
  ]) expectError(await send({ route, query }), 400, 'invalid-query');
  for (const query of ['site=missing', `${unicode}&group=${'a'.repeat(64)}&reason=clear&device=pc1`]) {
    expectError(await send({ route, query }), 404, 'not-found');
  }
  const readPreflight = async (site, reason, headers) => {
    const response = await send({ route, query: new URLSearchParams({ site, reason, device: 'pc1' }), headers });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const page = JSON.parse(response.body);
    assert.equal(new Date(page.asOf).toISOString(), page.asOf);
    return page;
  };
  const isolated = await readPreflight(site, 'evidence');
  const counts = { space: 0, windows: 0, macos: 0, linux: 0, unknown: 0, evidence: 0, clear: 0 };
  assert.deepEqual(isolated, {
    scopeRevision, asOf: isolated.asOf, siteId: site, groupId: null, reason: 'evidence',
    device: 'pc1', total: 0, counts, items: [],
  });
  const selected = await readPreflight('s1', 'evidence');
  assert.deepEqual(selected, {
    ...isolated, asOf: selected.asOf, siteId: 's1', total: 1, counts: { ...counts, evidence: 1 },
    items: [{ id: 'pc1', generation: 1, os: 'unknown', status: 'never', preflight: null }],
  });
  const withHeader = await readPreflight('s1', 'evidence', { 'X-Rete-Version-Evidence': '1' });
  assert.deepEqual(withHeader, { ...selected, asOf: withHeader.asOf });
});

test('member scope HTTPS accepts one share coverage opt-in only with a grant', async t => {
  const { config, browserPort } = await serverFixture(t);
  const admin = { role: 'admin' };
  const viewer = { role: 'viewer' };
  const scopeRevision = 'scope';
  const grant = 'abcdefab-1234-4000-8000-000000000001';
  const page = { grant, counts: { admin: 0, viewer: 0 }, items: [], nextCursor: null };
  const coverage = { total: 2, otherSites: 1, unassigned: 1 };
  const memberScopes = t.mock.fn((_actor, _params, extended) =>
    extended ? { ...page, coverage } : page);
  const server = await startServer(config, {
    createAuth: () => ({ member: req => ({ admin, viewer })[req.headers.cookie] ?? null }),
    createRegistry: () => ({
      me: member => ({ scopeRevision, permissions: { organization: member === admin } }),
      memberScopes,
      close() {},
    }),
  });
  t.after(() => server.close());

  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/member-scopes';
  const query = 'device=pc1&generation=1&site=s1&team=support&role=viewer';
  const grantQuery = `${query}&grant=${grant}`;
  const header = 'X-Rete-Share-Coverage';
  const send = (value, params = grantQuery, cookie = 'admin') => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: `${path}?${params}`,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: cookie, 'X-Rete-Scope-Revision': scopeRevision,
      ...(value === undefined ? {} : { [header]: value }),
    },
  });

  expectError(await send('0', grantQuery, 'missing'), 401, 'unauthenticated');
  expectError(await send('0', grantQuery, 'viewer'), 403, 'forbidden');
  for (const value of ['', '0', '01', '1, 1', ['1', '1']]) {
    expectError(await send(value), 400, 'invalid-query');
  }
  expectError(await send('1', query), 400, 'invalid-query');
  assert.equal(memberScopes.mock.callCount(), 0);

  const legacy = await send();
  assert.equal(legacy.status, 200);
  assert.deepEqual(JSON.parse(legacy.body), page);
  assert.deepEqual(memberScopes.mock.calls[0].arguments, [admin, new URLSearchParams(grantQuery)]);
  const optedIn = await send('1');
  assert.equal(optedIn.status, 200);
  assert.deepEqual(JSON.parse(optedIn.body), { ...page, coverage });
  assert.deepEqual(memberScopes.mock.calls[1].arguments, [admin, new URLSearchParams(grantQuery), true]);
});

test('member scope HTTPS GET authenticates before parsing and isolates revisions and cursors across restart', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'fixture-admin', role: 'admin', sites: [] };
  const site = ' 서울 + 연구 & 개발 ';
  const extraViewers = Array.from({ length: 20 }, (_, index) => ({
    ...viewer, id: `viewer-${index}`, subject: `fixture-viewer-${index}`, sites: [site],
  }));
  config.sites.push({ id: site, label: '빈 사업장' });
  config.members.push(admin, ...extraViewers);
  let server;
  let sessions;
  const start = async () => {
    sessions = new Map([['test=admin', admin], ['test=viewer', viewer]]);
    server = await startServer(config, {
      createAuth: () => ({ member: req => sessions.get(req.headers.cookie) ?? null }),
      createRegistry,
    });
  };
  t.after(() => server?.close());
  await start();
  const ca = await readFile(config.tls.deviceCa);
  const path = API + '/member-scopes';
  const send = ({ url = path, revision, method = 'GET', headers, body } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path: url, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: 'test=admin',
      ...(revision === undefined ? {} : { 'X-Rete-Scope-Revision': revision }), ...headers,
    },
  }, body);
  const currentRevision = async cookie => {
    const result = await send({ url: API + '/me', headers: { Cookie: cookie } });
    assert.equal(result.status, 200);
    return JSON.parse(result.body).scopeRevision;
  };
  const revision = await currentRevision('test=admin');
  const viewerRevision = await currentRevision('test=viewer');
  const malformed = path + '?unknown=x&cursor=bad';
  const db = new DatabaseSync(config.db);
  try {
    const counts = () => db.prepare('SELECT returned_count FROM member_scope_read_audit ORDER BY rowid')
      .all().map(row => row.returned_count);
    for (const headers of [
      { Cookie: 'test=missing' },
      { Cookie: 'test=missing', Authorization: `Bearer ${'a'.repeat(64)}` },
      { Authorization: `Bearer ${'a'.repeat(64)}` },
    ]) {
      expectError(await send({ url: malformed, revision, headers }), 401, 'unauthenticated');
    }
    expectError(await send({ url: malformed, revision: viewerRevision, headers: { Cookie: 'test=viewer' } }),
      403, 'forbidden');
    for (const rejected of [undefined, 'stale', [revision, revision]]) {
      expectError(await send({ url: malformed, revision: rejected }), 403, 'forbidden');
    }
    for (const query of ['unknown=x', 'role=', 'role=owner', 'role=admin&role=viewer', 'site=', 'site=s1&site=s1',
      'member=', 'member=bad%2Fid', 'member=m1&member=m1', 'cursor=', 'cursor=a&cursor=b',
      'device=pc1&generation=1', 'site=s1&device=pc1', 'site=s1&device=pc1&generation=01']) {
      expectError(await send({ url: `${path}?${query}`, revision }), 400, 'invalid-query');
    }
    for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
      expectError(await send({ revision, headers, body: '{}' }), 400, 'invalid-query');
    }
    expectError(await send({ revision, method: 'POST' }), 404, 'not-found');
    expectError(await send({ url: path + '?site=missing', revision }), 404, 'not-found');
    expectError(await send({ url: path + '?cursor=invalid', revision }), 400, 'cursor-expired');
    const deviceReaders = path + '?site=s1&device=pc1&generation=1';
    expectError(await send({ url: deviceReaders, revision: viewerRevision, headers: { Cookie: 'test=viewer' } }),
      403, 'forbidden');
    expectError(await send({ url: path + '?site=s1&device=pc1&generation=2', revision }), 404, 'not-found');
    assert.deepEqual(counts(), []);

    const selectedSite = `${path}?${new URLSearchParams({ site })}`;
    for (const action of ["RAISE(ABORT, 'fixture failure')", 'RAISE(IGNORE)']) {
      db.exec(`CREATE TRIGGER member_scope_fault BEFORE INSERT ON member_scope_read_audit
        BEGIN SELECT ${action}; END`);
      expectError(await send({ url: selectedSite, revision }), 503, 'unavailable');
      expectError(await send({ url: deviceReaders, revision }), 503, 'unavailable');
      assert.deepEqual(counts(), []);
      db.exec('DROP TRIGGER member_scope_fault');
    }

    db.exec(`
      CREATE TABLE member_scope_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE member_scope_child (parent INTEGER
        REFERENCES member_scope_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER member_scope_fault AFTER INSERT ON member_scope_read_audit
      BEGIN INSERT INTO member_scope_child VALUES (1); END;
    `);
    expectError(await send({ url: selectedSite, revision }), 503, 'unavailable');
    expectError(await send({ url: deviceReaders, revision }), 503, 'unavailable');
    assert.deepEqual(counts(), []);
    db.exec('DROP TRIGGER member_scope_fault');

    const response = await send({ url: selectedSite, revision });
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    const first = JSON.parse(response.body);
    assert.equal(first.siteId, site);
    assert.deepEqual(first.counts, { admin: 1, viewer: 20 });
    assert.equal(first.items.length, 20);
    assert.ok(first.nextCursor);
    const next = `${path}?${new URLSearchParams({ site, cursor: first.nextCursor })}`;
    const second = await send({ url: next, revision });
    assert.equal(second.status, 200);
    const last = JSON.parse(second.body);
    assert.equal(last.items.length, 1);
    assert.equal(last.nextCursor, null);
    assert.deepEqual(counts(), [20, 1]);

    await server.close();
    config.members = config.members.filter(member => member.id !== extraViewers[0].id)
      .map(member => member.id === extraViewers[1].id ? { ...member, sites: [] } : member);
    await start();
    const current = await currentRevision('test=admin');
    assert.notEqual(current, revision);
    expectError(await send({ url: next, revision }), 403, 'forbidden');
    expectError(await send({ url: next, revision: current }), 400, 'cursor-expired');
    assert.deepEqual(counts(), [20, 1]);
    const updated = await send({ url: selectedSite, revision: current });
    assert.equal(updated.status, 200);
    const page = JSON.parse(updated.body);
    assert.deepEqual(page.counts, { admin: 1, viewer: 18 });
    assert.equal(page.items.length, 19);
    assert.equal(page.nextCursor, null);
    assert.ok(page.items.every(item => ![extraViewers[0].id, extraViewers[1].id].includes(item.id)));
    assert.deepEqual(counts(), [20, 1, 19]);
    const deviceResponse = await send({ url: deviceReaders, revision: current });
    assert.equal(deviceResponse.status, 200);
    assert.equal(deviceResponse.headers['cache-control'], 'no-store');
    const readers = JSON.parse(deviceResponse.body);
    assert.deepEqual([readers.device, readers.generation, readers.siteId], ['pc1', 1, 's1']);
    assert.deepEqual(readers.items, [
      { id: admin.id, label: admin.label, role: 'admin', siteIds: null },
      { id: viewer.id, label: viewer.label, role: 'viewer', siteIds: ['s1'] },
    ]);
    assert.deepEqual(counts(), [20, 1, 19, 2]);
  } finally {
    db.close();
  }
});

test('asset lookup HTTPS GET requires a current human administrator and commits every successful read audit', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'fixture-admin', role: 'admin', sites: [] };
  config.members.push(admin);
  const site = ' 서울 + 연구 & 개발 ';
  config.sites.push({ id: site, label: 'Site' });
  config.plannedAssets = [{ id: 'Asset_1', name: 'Planned asset', site }];
  const previous = createRegistry(config);
  let staleRevision;
  try {
    staleRevision = previous.me(admin).scopeRevision;
  } finally {
    previous.close();
  }

  const members = new Map([
    ['test=admin', admin], ['test=viewer', viewer],
    ['test=wrong-issuer', { ...admin, issuer: 'fixture-other-issuer' }],
    ['test=wrong-subject', { ...admin, subject: 'fixture-other-subject' }],
  ]);
  const server = await startServer(config, {
    createAuth: () => ({ member: req => members.get(req.headers.cookie) ?? null }),
    createRegistry,
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const route = API + '/asset-lookup';
  const request = ({ path, method = 'GET', cookie = 'test=admin', headers, body }) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path, method,
    headers: { Host: `console.localhost:${browserPort}`, Cookie: cookie, ...headers },
  }, body);
  const sessionRevision = async cookie => {
    const response = await request({ path: API + '/me', cookie });
    assert.equal(response.status, 200);
    return JSON.parse(response.body).scopeRevision;
  };
  const revision = await sessionRevision('test=admin');
  const viewerRevision = await sessionRevision('test=viewer');
  assert.notEqual(revision, staleRevision);
  const send = ({
    query = 'device=Asset_1', scopeRevision = revision, cookie, method, headers, body,
  } = {}) => request({
    path: `${route}?${query}`, method, cookie, body,
    headers: { ...(scopeRevision === null ? {} : { 'X-Rete-Scope-Revision': scopeRevision }), ...headers },
  });

  const db = new DatabaseSync(config.db);
  try {
    const table = 'asset_lookup_audit';
    const audit = () => db.prepare(`SELECT * FROM ${table} ORDER BY rowid`).all().map(row => ({ ...row }));
    assert.deepEqual(db.prepare(`PRAGMA table_info(${table})`).all().map(row => [row.name, row.type, row.notnull]), [
      ['organization_id', 'TEXT', 1], ['actor_hash', 'TEXT', 1],
      ['recorded_at', 'TEXT', 1], ['returned_count', 'INTEGER', 1],
    ]);
    assert.equal(db.prepare('SELECT strict FROM pragma_table_list WHERE name = ?').get(table).strict, 1);
    assert.throws(() => db.prepare(`INSERT INTO ${table} VALUES (?, ?, ?, 2)`)
      .run('org', 'fixture-actor', '2026-01-01T00:00:00.000Z'), /CHECK constraint failed/);

    const bearer = { Authorization: `Bearer ${'a'.repeat(64)}` };
    for (const cookie of ['test=missing', 'test=admin']) {
      expectError(await send({ cookie, headers: bearer }), 401, 'unauthenticated');
    }
    expectError(await send({ cookie: 'test=missing' }), 401, 'unauthenticated');
    expectError(await send({ cookie: 'test=viewer', scopeRevision: viewerRevision }), 403, 'forbidden');
    for (const cookie of ['test=wrong-issuer', 'test=wrong-subject']) {
      expectError(await send({ cookie }), 403, 'forbidden');
    }
    for (const scopeRevision of [null, staleRevision, [revision, revision]]) {
      expectError(await send({ scopeRevision }), 403, 'forbidden');
    }
    expectError(await send({ method: 'POST' }), 404, 'not-found');
    for (const query of ['', 'device=', 'device=pc1&device=pc1', 'device=pc1&generation=1',
      'device=pc1&extra=x', 'device=pc%2F1', 'device=pc1%0A']) {
      expectError(await send({ query }), 400, 'invalid-query');
    }
    for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
      expectError(await send({ headers, body: '{}' }), 400, 'invalid-request');
    }
    assert.deepEqual(audit(), []);

    const expectFailedReads = async () => {
      for (const query of ['device=Asset_1', 'device=asset_1']) {
        expectError(await send({ query }), 503, 'unavailable');
      }
      assert.deepEqual(audit(), []);
    };
    for (const action of ["RAISE(ABORT, 'fixture failure')", 'RAISE(IGNORE)']) {
      db.exec(`CREATE TRIGGER asset_lookup_fault BEFORE INSERT ON ${table} BEGIN SELECT ${action}; END`);
      await expectFailedReads();
      db.exec('DROP TRIGGER asset_lookup_fault');
    }
    db.exec(`
      CREATE TABLE asset_lookup_parent (id INTEGER PRIMARY KEY);
      CREATE TABLE asset_lookup_child (parent INTEGER
        REFERENCES asset_lookup_parent(id) DEFERRABLE INITIALLY DEFERRED);
      CREATE TRIGGER asset_lookup_fault AFTER INSERT ON ${table}
      BEGIN INSERT INTO asset_lookup_child VALUES (1); END;
    `);
    await expectFailedReads();
    assert.deepEqual(db.prepare('SELECT * FROM asset_lookup_child').all(), []);
    db.exec('DROP TRIGGER asset_lookup_fault');

    for (const [id, record] of [
      ['Asset_1', { kind: 'planned', siteId: site, name: 'Planned asset' }],
      ['asset_1', null],
    ]) {
      const response = await send({ query: `device=${id}` });
      assert.equal(response.status, 200);
      assert.equal(response.headers['cache-control'], 'no-store');
      const result = JSON.parse(response.body);
      assert.equal(new Date(result.asOf).toISOString(), result.asOf);
      assert.deepEqual(result, { scopeRevision: revision, asOf: result.asOf, id, record });
      const last = audit().at(-1);
      assert.equal(last.recorded_at, result.asOf);
      assert.equal(last.organization_id, config.organization.id);
    }
    assert.deepEqual(audit().map(row => row.returned_count), [1, 0]);
  } finally {
    db.close();
  }
});

test('asset batch HTTPS requires a current human administrator and validates the query and first receipt header', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin' };
  const route = API + '/asset-batch';
  const firstReceiptHeader = 'X-Rete-First-Receipt';
  const firstReceiptHeaders = { [firstReceiptHeader]: '1' };
  const scopeRevision = 'fixture-scope';
  const asOf = '2026-12-28T00:00:00.000Z';
  const sessions = new Map([
    [admin, { scopeRevision, permissions: { organization: true }, assetBatchSupported: true }],
    [viewer, { scopeRevision: 'viewer-scope', permissions: { organization: false } }],
  ]);
  const record = { kind: 'planned', siteId: 's1', name: 'Fixture asset' };
  const assetBatch = t.mock.fn((_member, params) => ({
    scopeRevision, asOf,
    items: params.getAll('device').map(id => ({ id, record: id === 'Asset_1' ? record : null })),
  }));
  const assetLookup = t.mock.fn((_member, params) => ({ scopeRevision, asOf, id: params.get('device'), record }));
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => ({ 'test=admin': admin, 'test=viewer': viewer })[req.headers.cookie] ?? null,
    }),
    createRegistry: () => ({ me: member => sessions.get(member), assetBatch, assetLookup, close() {} }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const send = ({
    path = route + '?device=Asset_1', method = 'GET', cookie = 'test=admin', revision = scopeRevision, headers, body,
  } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path, method,
    headers: {
      Host: `console.localhost:${browserPort}`, Cookie: cookie,
      ...(revision === null ? {} : { 'X-Rete-Scope-Revision': revision }), ...headers,
    },
  }, body);

  expectError(await send({ cookie: 'test=missing' }), 401, 'unauthenticated');
  expectError(await send({ headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
  expectError(await send({ cookie: 'test=viewer', revision: 'viewer-scope' }), 403, 'forbidden');
  for (const revision of [null, 'stale', [scopeRevision, scopeRevision]]) {
    expectError(await send({ revision }), 403, 'forbidden');
  }
  expectError(await send({ method: 'POST' }), 404, 'not-found');
  expectError(await send({ path: route }), 400, 'invalid-query');
  expectError(await send({ path: route, headers: firstReceiptHeaders }), 400, 'invalid-query');
  expectError(await send({ cookie: 'test=viewer', revision: 'viewer-scope', headers: firstReceiptHeaders }),
    403, 'forbidden');
  for (const value of ['', '0', '1, 1', ['1', '1']]) {
    expectError(await send({ headers: { [firstReceiptHeader]: value } }), 400, 'invalid-query');
  }
  const devices = Array.from({ length: 20 }, (_, i) => ['device', `fixture-${i}`]).reverse();
  for (const query of [
    '', 'device=', 'device=pc1&device=pc1', 'device=pc1&expected=1', 'device=pc%2F1', 'device=pc1%0A',
    `device=${'a'.repeat(65)}`, new URLSearchParams([...devices, ['device', 'overflow']]),
  ]) {
    expectError(await send({ path: `${route}?${query}` }), 400, 'invalid-query');
  }
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ headers, body: '{}' }), 400, 'invalid-query');
  }
  assert.equal(assetBatch.mock.callCount(), 0);

  const ids = ['asset_1', 'Asset_1'];
  const params = new URLSearchParams(ids.map(id => ['device', id]));
  const response = await send({ path: `${route}?${params}` });
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.deepEqual(JSON.parse(response.body), {
    scopeRevision, asOf, items: [{ id: ids[0], record: null }, { id: ids[1], record }],
  });
  assert.deepEqual(assetBatch.mock.calls[0].arguments, [admin, params]);
  const optedIn = await send({ path: `${route}?${params}`, headers: firstReceiptHeaders });
  assert.equal(optedIn.status, 200);
  assert.deepEqual(JSON.parse(optedIn.body), JSON.parse(response.body));
  assert.deepEqual(assetBatch.mock.calls[1].arguments, [admin, params, true]);

  const max = await send({ path: `${route}?${new URLSearchParams(devices)}` });
  assert.equal(max.status, 200);
  assert.deepEqual(JSON.parse(max.body).items, devices.map(([, id]) => ({ id, record: null })));
  assetBatch.mock.mockImplementationOnce(() => { throw new Error('fixture audit failure'); });
  expectError(await send({ headers: firstReceiptHeaders }), 503, 'unavailable');

  const single = await send({ path: API + '/asset-lookup?device=Asset_1', headers: firstReceiptHeaders });
  assert.equal(single.status, 200);
  assert.deepEqual(JSON.parse(single.body), { scopeRevision, asOf, id: 'Asset_1', record });
  assert.deepEqual(assetLookup.mock.calls[0].arguments, [admin, new URLSearchParams('device=Asset_1')]);
  for (const [cookie, member] of [['test=admin', admin], ['test=viewer', viewer]]) {
    const session = await send({ path: API + '/me', cookie });
    assert.equal(session.status, 200);
    assert.deepEqual(JSON.parse(session.body), sessions.get(member));
  }
});

test('batch device HTTPS reads require a current administrator session and audit only authorized hits', async t => {
  const { config, browserPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, id: 'admin', subject: 'admin', role: 'admin', sites: [] };
  const other = { ...admin, id: 'other', subject: 'other' };
  const accounts = new Map([['test=admin', admin], ['test=other', other], ['test=viewer', viewer]]);
  config.members.push(admin, other);
  const operation = 'abcdefab-1234-4000-8000-000000000001';
  const revisions = new Map();
  let started;
  const server = await startServer(config, {
    createAuth: () => ({ member: req => accounts.get(req.headers.cookie) ?? null }),
    createRegistry(config) {
      const registry = createRegistry(config);
      const { editVersion } = registry.detail(admin, 'pc1').device;
      started = registry.startWatchBatch(admin, { operationId: operation, targets: [{ id: 'pc1', editVersion }] });
      for (const [cookie, member] of accounts) revisions.set(cookie, registry.me(member).scopeRevision);
      return registry;
    },
  });
  t.after(() => server.close());
  const db = new DatabaseSync(config.db);
  t.after(() => db.close());
  const audit = () => db.prepare('SELECT * FROM report_watch_device_audit ORDER BY rowid').all()
    .map(row => ({ ...row }));
  const ca = await readFile(config.tls.deviceCa);
  const query = `operation=${operation}&device=pc1`;
  const route = API + '/batch-device';
  const send = ({ path = `${route}?${query}`, cookie = 'test=admin', method = 'GET', headers, body } = {}) =>
    exchange({
      port: browserPort, ca, servername: 'console.localhost', path, method,
      headers: {
        Host: `console.localhost:${browserPort}`, Cookie: cookie,
        'X-Rete-Scope-Revision': revisions.get(cookie) ?? 'missing', ...headers,
      },
    }, body);

  expectError(await send({ cookie: 'test=missing' }), 401, 'unauthenticated');
  expectError(await send({ headers: { Authorization: `Bearer ${'a'.repeat(64)}` } }), 401, 'unauthenticated');
  expectError(await send({ cookie: 'test=viewer' }), 403, 'forbidden');
  for (const revision of ['', 'stale', [revisions.get('test=admin'), revisions.get('test=admin')]]) {
    expectError(await send({ headers: { 'X-Rete-Scope-Revision': revision } }), 403, 'forbidden');
  }
  expectError(await send({ cookie: 'test=other' }), 404, 'not-found');
  expectError(await send({ path: `${route}?operation=${operation}&device=pc2` }), 404, 'not-found');
  expectError(await send({ method: 'POST' }), 404, 'not-found');
  for (const invalid of [
    '', 'device=pc1', `operation=${operation}`, 'operation=&device=pc1',
    `operation=${operation}&device=`, `operation=${operation.toUpperCase()}&device=pc1`,
    `operation=${operation}&device=pc1%0A`, `operation=${operation}&device=pc%2F1`,
    `${query}&device=pc1`, `${query}&operation=${operation}`, `${query}&extra=x`,
    `operation=${operation}&operation=${operation}`, 'device=pc1&device=pc1',
  ]) {
    expectError(await send({ path: `${route}?${invalid}` }), 400, 'invalid-query');
  }
  for (const headers of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
    expectError(await send({ headers, body: '{}' }), 400, 'invalid-query');
  }
  assert.deepEqual(audit(), []);

  const response = await send();
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const detail = JSON.parse(response.body);
  const { items: [item], ...identity } = started;
  assert.equal(new Date(detail.asOf).toISOString(), detail.asOf);
  assert.ok(detail.asOf >= started.startedAt);
  assert.deepEqual(detail, {
    ...identity, asOf: detail.asOf, item, status: 'never-reported', lastReportAt: null, lastSequence: null,
  });
  const [entry] = audit();
  assert.equal(audit().length, 1);
  assert.match(entry.actor_hash, /^[0-9a-f]{64}$/);
  assert.deepEqual(entry, {
    operation_id: operation, actor_hash: entry.actor_hash, id: 'pc1', generation: 1, recorded_at: detail.asOf,
  });
  assert.equal(db.prepare('SELECT count(*) AS n FROM report_watch_batch_audit').get().n, 1);
});

test('group impact HTTPS POST requires a current browser administrator and bounded JSON', async t => {
  const { config, dir, browserPort, reportPort } = await serverFixture(t);
  const viewer = config.members[0];
  const admin = { ...viewer, role: 'admin', id: 'm2', subject: 'admin' };
  const otherAdmin = { ...admin, id: 'm3', subject: 'other-admin' };
  config.members.push(admin, otherAdmin);
  let recheck = () => admin;
  let checks = 0;
  const server = await startServer(config, {
    createAuth: () => ({
      member(req) {
        if (req.headers.cookie === 'test=viewer') return viewer;
        return req.headers.cookie === 'test=admin' ? (checks++ === 0 ? admin : recheck()) : null;
      },
    }),
  });
  t.after(() => server.close());
  const ca = await readFile(config.tls.deviceCa);
  const options = { port: browserPort, ca, servername: 'console.localhost' };
  const host = `console.localhost:${browserPort}`;
  async function get(route, cookie, revision) {
    const response = await exchange({ ...options, path: API + route, headers: {
      Host: host, Cookie: cookie, ...(revision && { 'X-Rete-Scope-Revision': revision }),
    } });
    assert.equal(response.status, 200);
    return JSON.parse(response.body);
  }
  const { scopeRevision } = await get('/me', 'test=admin');
  const viewerScope = (await get('/me', 'test=viewer')).scopeRevision;
  const { device: { editVersion } } = await get('/clients/pc1', 'test=admin', scopeRevision);
  const target = { id: 'pc1', editVersion };
  const body = JSON.stringify({ targets: [target], group: ' 서울 Cafe\u0301 ' });
  const path = API + '/group-impact';
  const send = (headers = {}, data = body, url = path) => {
    checks = 0;
    return exchange({ ...options, path: url, method: 'POST', headers: {
      Host: host, Origin: config.origin, Cookie: 'test=admin',
      'Content-Type': 'application/json', 'X-Rete-Scope-Revision': scopeRevision, ...headers,
    } }, data);
  };

  expectError(await send({ Cookie: 'test=missing' }), 401, 'unauthenticated');
  expectError(await send({ Cookie: 'test=viewer', 'X-Rete-Scope-Revision': viewerScope }, '{'), 403, 'forbidden');
  expectError(await send({ Authorization: `Bearer ${'a'.repeat(64)}` }), 401, 'unauthenticated');
  expectError(await send({ Origin: 'https://foreign.localhost' }), 403, 'forbidden');
  expectError(await send({ Origin: [config.origin, config.origin] }), 403, 'forbidden');
  expectError(await send({ 'X-Rete-Scope-Revision': 'stale' }), 403, 'forbidden');
  expectError(await send({ 'X-Rete-Scope-Revision': [scopeRevision, scopeRevision] }), 403, 'forbidden');
  for (const query of ['?', '?extra=1']) {
    expectError(await send({}, body, path + query), 400, 'invalid-assignment');
  }
  expectError(await send({ 'Content-Type': 'text/plain' }), 415, 'unsupported-media-type');
  expectError(await send({ 'Content-Length': 32769 }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({ 'Transfer-Encoding': 'chunked' }, ' '.repeat(32769)), 413, 'body-too-large');
  expectError(await send({}, '{'), 400, 'invalid-assignment');
  expectError(await send({}, JSON.stringify({ targets: [target], group: null, extra: true })), 400, 'invalid-assignment');
  for (const [postBodyMember, status, code] of [
    [null, 401, 'unauthenticated'], [viewer, 403, 'forbidden'], [otherAdmin, 403, 'forbidden'],
  ]) {
    recheck = () => postBodyMember;
    expectError(await send(), status, code);
  }
  recheck = () => admin;

  const cert = await readFile(join(dir, 'device.pem'));
  const key = await readFile(join(dir, 'device.key'));
  expectError(await exchange({ port: reportPort, ca, cert, key, method: 'POST', path }, body), 404, 'not-found');
  for (const [patch, status, code] of [
    [{ id: 'absent' }, 404, 'not-found'], [{ editVersion: 'f'.repeat(64) }, 409, 'stale-assignment'],
  ]) {
    expectError(await send({}, JSON.stringify({ targets: [{ ...target, ...patch }], group: null })), status, code);
  }

  const db = new DatabaseSync(config.db);
  t.after(() => db.close());
  const count = db.prepare('SELECT count(*) AS count FROM group_impact_audit');
  assert.equal(count.get().count, 0);
  const duplicateGroup = body.replace(/,"group":/, ',"group":null,"group":');
  const padded = duplicateGroup + ' '.repeat(32768 - Buffer.byteLength(duplicateGroup));
  assert.equal(Buffer.byteLength(padded), 32768);
  const response = await send({}, padded);
  assert.equal(response.status, 200);
  assert.equal(response.headers['cache-control'], 'no-store');
  const page = JSON.parse(response.body);
  const zero = { inventory: 0, policy: 0, watches: 0 };
  assert.equal(new Date(page.asOf).toISOString(), page.asOf);
  assert.deepEqual(page, {
    scopeRevision, asOf: page.asOf, siteId: 's1', group: '서울 Café', after: zero,
    items: [{ ...target, before: zero, changed: true }],
  });
  assert.equal(count.get().count, 1);

  db.exec(`
    CREATE TRIGGER ignore_group_impact BEFORE INSERT ON group_impact_audit
    BEGIN SELECT RAISE(IGNORE); END
  `);
  expectError(await send(), 503, 'unavailable');
  assert.equal(count.get().count, 1);
});

test('my logins HTTPS enforces the browser contract and persists only successful audits', async t => {
  const { config, browserPort } = await serverFixture(t);
  const member = config.members[0];
  const cookie = 'test=viewer';
  const sessionRevision = 'a'.repeat(32);
  const loginsRevision = 'b'.repeat(64);
  const nextRevision = 'c'.repeat(64);
  const startedAt = '2026-01-01T00:00:00.000Z';
  const latestOtherAt = '2026-01-01T01:00:00.000Z';
  let otherCount = 2;
  const server = await startServer(config, {
    createAuth: () => ({
      member: req => req.headers.cookie === cookie ? member : null,
      sessionRevision: () => sessionRevision,
      myLogins(req, expectedRevision, audit) {
        assert.equal(req.headers.cookie, cookie);
        if (expectedRevision !== null && (expectedRevision !== loginsRevision || otherCount === 0)) {
          throw new RequestError(409, 'stale-logins');
        }
        const revokedCount = expectedRevision === null ? 0 : otherCount;
        audit(expectedRevision === null ? 'read' : 'revoke', otherCount);
        otherCount -= revokedCount;
        return {
          revision: otherCount ? loginsRevision : nextRevision, startedAt, otherCount,
          latestOtherAt: otherCount ? latestOtherAt : null, revokedCount,
        };
      },
    }),
    createRegistry,
  });
  t.after(() => server.close());
  const db = new DatabaseSync(config.db);
  t.after(() => db.close());
  db.exec(`
    CREATE TABLE login_action (action TEXT PRIMARY KEY) STRICT;
    INSERT INTO login_action VALUES ('read'), ('revoke');
    DROP TABLE console_login_audit;
    CREATE TABLE console_login_audit (
      organization_id TEXT NOT NULL,
      actor_hash TEXT NOT NULL,
      action TEXT NOT NULL CHECK (action IN ('read', 'revoke'))
        REFERENCES login_action(action) DEFERRABLE INITIALLY DEFERRED,
      recorded_at TEXT NOT NULL,
      other_count INTEGER NOT NULL CHECK (other_count BETWEEN 0 AND 4095 AND
        (action = 'read' OR other_count > 0))
    ) STRICT;
  `);
  const ca = await readFile(config.tls.deviceCa);
  const route = API + '/my-logins';
  const send = ({ path = route, method = 'GET', headers, body } = {}) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path, method,
    headers: { Host: `console.localhost:${browserPort}`, Cookie: cookie, ...headers },
  }, body);
  const me = await send({ path: API + '/me' });
  assert.equal(me.status, 200);
  const { scopeRevision } = JSON.parse(me.body);
  assert.equal(me.headers['x-rete-session-revision'], sessionRevision);
  const scoped = { 'X-Rete-Scope-Revision': scopeRevision, 'X-Rete-Session-Revision': sessionRevision };
  const post = { ...scoped, Origin: config.origin, 'X-Rete-Logins-Revision': loginsRevision };

  const audit = () => db.prepare('SELECT * FROM console_login_audit ORDER BY rowid').all().map(row => ({ ...row }));
  expectError(await send({ headers: { ...scoped, Cookie: 'test=missing' } }), 401, 'unauthenticated');
  expectError(await send({ headers: { ...scoped, Authorization: `Bearer ${'e'.repeat(64)}` } }), 401, 'unauthenticated');
  expectError(await send({ headers: { ...scoped, 'X-Rete-Scope-Revision': 'stale' } }), 403, 'forbidden');
  for (const origin of [undefined, 'https://elsewhere.invalid', [config.origin, config.origin]]) {
    const headers = { ...post, Origin: origin };
    if (origin === undefined) delete headers.Origin;
    expectError(await send({ method: 'POST', headers }), 403, 'forbidden');
  }
  for (const invalid of [undefined, 'B'.repeat(64), 'b'.repeat(63), [loginsRevision, loginsRevision]]) {
    const headers = { ...post, 'X-Rete-Logins-Revision': invalid };
    if (invalid === undefined) delete headers['X-Rete-Logins-Revision'];
    expectError(await send({ method: 'POST', headers }), 400, 'invalid-query');
  }
  expectError(await send({ headers: { ...scoped, 'X-Rete-Logins-Revision': loginsRevision } }), 400, 'invalid-query');
  expectError(await send({ method: 'POST', headers: { ...post, 'X-Rete-Logins-Revision': nextRevision } }), 409, 'stale-logins');
  for (const [method, headers] of [['GET', scoped], ['POST', post]]) {
    for (const suffix of ['?', '?unused=1']) {
      expectError(await send({ path: route + suffix, method, headers }), 400, 'invalid-query');
    }
    for (const framing of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
      expectError(await send({ method, headers: { ...headers, ...framing }, body: '{}' }), 400, 'invalid-query');
    }
  }
  assert.deepEqual(audit(), []);

  const page = { scopeRevision, revision: loginsRevision, startedAt, otherCount: 2, latestOtherAt, revokedCount: 0 };
  const expectPage = (response, expected) => {
    assert.equal(response.status, 200);
    assert.equal(response.headers['cache-control'], 'no-store');
    assert.equal(response.headers['set-cookie'], undefined);
    assert.equal(response.headers['x-rete-session-revision'], undefined);
    assert.deepEqual(JSON.parse(response.body), expected);
  };

  for (const expression of ["RAISE(ABORT, 'fixture failure')", 'RAISE(IGNORE)']) {
    db.exec(`CREATE TRIGGER login_fault BEFORE INSERT ON console_login_audit BEGIN SELECT ${expression}; END`);
    expectError(await send({ headers: scoped }), 503, 'unavailable');
    expectError(await send({ method: 'POST', headers: post }), 503, 'unavailable');
    assert.deepEqual(audit(), []);
    assert.equal(otherCount, 2);
    db.exec('DROP TRIGGER login_fault');
  }
  expectPage(await send({ headers: scoped }), page);
  const priorAudit = audit();
  for (const statement of [
    'DELETE FROM console_login_audit WHERE rowid = NEW.rowid',
    'UPDATE console_login_audit SET other_count = NEW.other_count + 1 WHERE rowid = NEW.rowid',
    `INSERT INTO console_login_audit (organization_id, actor_hash, action, recorded_at, other_count)
      VALUES (NEW.organization_id, NEW.actor_hash, NEW.action, NEW.recorded_at, NEW.other_count)`,
  ]) {
    db.exec(`CREATE TRIGGER login_fault AFTER INSERT ON console_login_audit BEGIN ${statement}; END`);
    for (const [method, headers] of [['GET', scoped], ['POST', post]]) {
      expectError(await send({ method, headers }), 503, 'unavailable');
      assert.deepEqual(audit(), priorAudit);
      assert.equal(otherCount, 2);
    }
    db.exec('DROP TRIGGER login_fault');
  }
  db.exec(`
    CREATE TABLE login_parent (id INTEGER PRIMARY KEY);
    CREATE TABLE login_child (parent INTEGER REFERENCES login_parent(id) DEFERRABLE INITIALLY DEFERRED);
    CREATE TRIGGER login_fault AFTER INSERT ON console_login_audit
    WHEN NEW.action = 'revoke' BEGIN INSERT INTO login_child VALUES (1); END;
  `);
  expectError(await send({ method: 'POST', headers: post }), 503, 'unavailable');
  assert.deepEqual(db.prepare('SELECT * FROM login_child').all(), []);
  assert.deepEqual(audit().map(row => row.action), ['read']);
  assert.equal(otherCount, 2);
  db.exec('DROP TRIGGER login_fault');

  // A single intact audit row passes the write checks, then fails at COMMIT.
  db.exec("DELETE FROM login_action WHERE action = 'revoke'");
  expectError(await send({ method: 'POST', headers: post }), 503, 'unavailable');
  assert.deepEqual(audit(), priorAudit);
  assert.equal(otherCount, 2);
  db.exec("INSERT INTO login_action VALUES ('revoke')");

  const empty = { ...page, revision: nextRevision, otherCount: 0, latestOtherAt: null };
  expectPage(await send({ method: 'POST', headers: post }), { ...empty, revokedCount: 2 });
  expectError(await send({ method: 'POST', headers: post }), 409, 'stale-logins');
  expectError(await send({ method: 'POST', headers: { ...post, 'X-Rete-Logins-Revision': nextRevision } }), 409, 'stale-logins');
  expectPage(await send({ headers: scoped }), empty);

  const rows = audit();
  assert.equal(rows.length, 3);
  const actorHash = rows[0].actor_hash;
  assert.match(actorHash, /^[a-f0-9]{64}$/);
  assert.deepEqual(rows, [['read', 2], ['revoke', 2], ['read', 0]].map(([action, count], i) => ({
    organization_id: config.organization.id, actor_hash: actorHash,
    action, recorded_at: new Date(rows[i].recorded_at).toISOString(), other_count: count,
  })));
});

test('auth fresh forwards only exact browser GET targets to loginFresh', async t => {
  const { config, browserPort } = await serverFixture(t);
  const ca = await readFile(config.tls.deviceCa);
  const marker = '/auth/fresh-test-marker';
  const seen = [];
  const loginFresh = t.mock.fn((req, res) => {
    seen.push(req.url);
    res.writeHead(302, { Location: marker });
    res.end();
    return true;
  });
  const server = await startServer(config, {
    createAuth: () => ({ loginFresh }),
    createRegistry: () => ({ close() {} }),
  });
  t.after(() => server.close());
  const send = (path, headers = {}, body) => exchange({
    port: browserPort, ca, servername: 'console.localhost', path,
    headers: { Host: `console.localhost:${browserPort}`, ...headers },
  }, body);

  const valid = ['/auth/fresh', '/auth/fresh?returnTo=approval'];
  for (const path of valid) {
    const response = await send(path);
    assert.equal(response.status, 302);
    assert.equal(response.headers.location, marker);
  }
  for (const path of [
    '/auth/fresh?', '/auth/fresh?returnTo=', '/auth/fresh?returnTo=other',
    '/auth/fresh?returnTo=Approval', '/auth/fresh?returnTo=approval&returnTo=approval',
    '/auth/fresh?returnTo=approval&returnTo=other', '/auth/fresh?returnTo=approval&extra=1',
    '/auth/fresh?extra=1', '/auth/fresh?returnTo=%61pproval', '/auth/fresh?%72eturnTo=approval',
    '/auth/fresh?returnTo=approval%2F', '/auth/fresh?returnTo=approval&',
  ]) {
    expectError(await send(path), 400, 'invalid-request');
  }
  for (const path of valid) {
    for (const framing of [{ 'Content-Length': 2 }, { 'Transfer-Encoding': 'chunked' }]) {
      expectError(await send(path, framing, '{}'), 400, 'invalid-request');
    }
  }
  assert.equal(loginFresh.mock.callCount(), 2);
  assert.deepEqual(seen, valid);
});
