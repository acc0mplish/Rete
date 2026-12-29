import assert from 'node:assert/strict';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { isDeepStrictEqual } from 'node:util';
import { createRegistry } from './registry.mjs';
import { createEnrollmentCodeLimiter, enrollmentCodeRoutes } from './server/enrollment-code.mjs';
import { headers, rejectRequest, RequestError, target } from './server/http.mjs';
import { authorizedMember } from './server/trust-rollout-route.mjs';

const origin = 'https://console.localhost:9443';
const organization = { id: 'fixture-organization', label: 'Organization' };
const asset = { id: 'fixture-device-a', site: 'fixture-site', name: 'Planned device A' };
const admin = { id: 'fixture-admin', label: 'Admin', role: 'admin', issuer: 'synthetic', subject: 'chain-admin', sites: [] };
const cookie = 'session=fixture-chain-admin';
const issuePath = '/api/management/enrollment-codes/' + asset.id;
const checkPath = '/api/development/v1/enrollment-code-check';
const lifetime = 600_000;

function deviceKey() {
  const { publicKey, privateKey } = generateKeyPairSync('ed25519');
  const spki = publicKey.export({ format: 'der', type: 'spki' });
  return {
    publicKey: spki.toString('base64url'),
    fingerprint: createHash('sha256').update(spki).digest('hex'),
    sign: fields => sign(null, Buffer.from(JSON.stringify(fields)), privateKey).toString('base64url'),
  };
}

function signedCheck(receipt, key, overrides) {
  const { id, organizationId, siteId, revision, code } = { ...receipt, ...overrides };
  return {
    id, organizationId, siteId, revision, code, publicKey: key.publicKey,
    signature: key.sign(['rete-development-enrollment-code-v1', organizationId, siteId, id, revision, code]),
  };
}

async function exchange(routes, url, body, fields = {}, onRead) {
  let read = false;
  const req = Object.assign(Readable.from((function* () {
    read = true;
    onRead?.();
    yield Buffer.from(JSON.stringify(body));
  })()), { url, method: 'POST', headers: { 'content-type': 'application/json', ...fields } });
  req.headersDistinct = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, [value]]));
  const response = {};
  const responseHeaders = {};
  const res = {
    setHeader(name, value) { responseHeaders[name] = value; },
    writeHead(status) { response.status = status; },
    end(payload) { response.body = JSON.parse(payload); },
  };
  headers(res);
  try {
    await routes(target(req).path)(req, res);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    rejectRequest(res, error.status, error.code);
  }
  assert.equal(responseHeaders['Cache-Control'], 'no-store');
  return { ...response, read };
}

function fixture(t) {
  t.mock.timers.enable({ apis: ['Date'], now: Date.UTC(2026, 0, 1) });
  const logs = ['log', 'info', 'debug', 'warn', 'error'].map(method => t.mock.method(console, method, () => {}));
  const directory = mkdtempSync(join(tmpdir(), 'rete-enrollment-chain-'));
  const path = join(directory, 'fleet.sqlite');
  const key = deviceKey();
  const config = {
    db: path, organization, members: [admin], devices: [],
    sites: [{ id: asset.site, label: 'Site' }], developmentEnrollmentCodes: true,
    plannedAssets: [asset], enrollmentCandidates: [{ id: asset.id, spkiSha256: key.fingerprint }],
  };
  let sessionRevision = 'a'.repeat(32);
  const auth = {
    member: req => req.headers.cookie === cookie ? admin : null,
    sessionRevision: req => req.headers.cookie === cookie ? sessionRevision : null,
  };
  let registry, limiter, routes, db;
  t.after(() => {
    limiter?.close();
    registry?.close();
    db?.close();
    rmSync(directory, { recursive: true, force: true });
  });
  function open() {
    registry = createRegistry(config);
    limiter = createEnrollmentCodeLimiter(path);
    routes = enrollmentCodeRoutes(registry, origin, limiter, req => authorizedMember(auth, registry, req, true), auth);
    db = new DatabaseSync(path, { readOnly: true });
  }
  function reopen() {
    limiter.close();
    limiter = undefined;
    registry.close();
    registry = undefined;
    db.close();
    db = undefined;
    open();
  }
  open();

  async function issue({ rotateDuringBody = false } = {}) {
    const pending = registry.enrollmentReview(admin, asset.id);
    const approved = registry.enrollmentReview(admin, asset.id, {
      action: 'approve', revision: pending.revision, spkiSha256: key.fingerprint,
    });
    assert.equal(approved.state, 'approved');
    const { id, siteId, organizationId, nonce, expiresAt } = registry.enrollmentProof(admin, asset.id, {
      action: 'challenge', revision: approved.revision,
    });
    const { revision } = approved;
    const { verifiedAt } = registry.enrollmentProof(admin, asset.id, {
      action: 'verify', revision, nonce, publicKey: key.publicKey,
      signature: key.sign(['rete-enrollment-proof-v1', organizationId, siteId, id, revision, nonce, expiresAt]),
    });
    const fields = {
      origin, cookie, 'x-rete-scope-revision': registry.me(admin).scopeRevision,
      'x-rete-session-revision': sessionRevision,
    };
    if (rotateDuringBody) {
      const status = () => [
        registry.enrollmentReview(admin, asset.id),
        registry.enrollmentProof(admin, asset.id),
        registry.enrollmentCodeStatus(admin, asset.id),
      ];
      const before = status();
      const rejected = await exchange(routes, issuePath, { revision, verifiedAt }, fields, () => {
        sessionRevision = 'b'.repeat(32);
      });
      assert.deepEqual(rejected, { status: 409, body: { code: 'stale-session' }, read: true });
      assert.deepEqual(status(), before);
      assert.deepEqual(audit(), []);
      assert.equal(db.prepare('SELECT count(*) AS count FROM enrollment_code').get().count, 0);
      fields['x-rete-session-revision'] = sessionRevision;
    }
    const result = await exchange(routes, issuePath, { revision, verifiedAt }, fields);
    assert.equal(result.status, 200);
    const receipt = result.body;
    assert.equal(/^[a-f0-9]{32}$/.test(receipt.code), true);
    assert.deepEqual([receipt.id, receipt.siteId, receipt.organizationId, receipt.revision],
      [asset.id, asset.site, organization.id, revision]);
    assert.equal(Date.parse(receipt.issuedAt), Date.now());
    assert.equal(Date.parse(receipt.expiresAt) - Date.parse(receipt.issuedAt), lifetime);
    return { receipt, nonce };
  }

  const audit = () => db.prepare('SELECT * FROM enrollment_code_audit ORDER BY rowid').all();
  function assertSideEffects(results, secrets) {
    assert.equal(db.prepare('SELECT count(*) AS count FROM installation').get().count, 0);
    const rows = audit();
    assert.deepEqual(rows.map(row => row.result), results);
    for (const row of rows.filter(row => row.result === 'failed')) {
      assert.equal([row.id, row.site_id, row.organization_id, row.actor_hash].every(value => value === null), true);
    }
    const persisted = JSON.stringify(rows);
    for (const secret of [cookie, admin.subject, ...secrets]) {
      assert.equal(persisted.includes(secret), false, 'Enrollment audit exposed request material');
    }
    assert.equal(logs.every(log => log.mock.callCount() === 0), true, 'Unexpected enrollment console output');
  }
  function assertNoStoredMarkers(markers) {
    for (const suffix of ['', '-wal', '-shm', '-journal']) {
      let bytes;
      try {
        bytes = readFileSync(path + suffix);
      } catch (error) {
        if (suffix && error.code === 'ENOENT') continue;
        throw error;
      }
      for (const marker of markers) {
        assert.equal(bytes.includes(marker), false, 'SQLite file exposed a request marker: fleet.sqlite' + suffix);
      }
    }
  }
  const check = (body, fields) => exchange(routes, checkPath, body, fields);
  return { key, issue, check, reopen, assertSideEffects, assertNoStoredMarkers };
}

const denied = { status: 403, body: { code: 'forbidden' }, read: true };
const consumed = { status: 200, body: { consumed: true }, read: true };
const limited = { status: 429, body: { code: 'rate-limited' }, read: false };

test('development enrollment check rejects and discards extra request fields', async t => {
  const { key, issue, check, reopen, assertSideEffects, assertNoStoredMarkers } = fixture(t);
  const { receipt, nonce } = await issue();
  const valid = signedCheck(receipt, key);
  const extras = {
    sessionKey: 'synthetic-enrollment-session-marker',
    screen: 'synthetic-enrollment-screen-marker',
    fileBody: 'synthetic-enrollment-file-marker',
  };
  const markers = Object.values(extras);
  const secrets = [nonce, receipt.code, valid.publicKey, valid.signature, ...markers];
  const invalid = { status: 400, body: { code: 'invalid-enrollment-code' }, read: true };
  for (const [field, marker] of Object.entries(extras)) {
    assert.equal(isDeepStrictEqual(await check({ ...valid, [field]: marker }), invalid), true,
      'Expected a sanitized invalid enrollment response for ' + field);
    assertNoStoredMarkers(markers);
  }
  assertSideEffects(['issued'], secrets);

  reopen();
  assertNoStoredMarkers(markers);
  assertSideEffects(['issued'], secrets);
  assert.equal(isDeepStrictEqual(await check(valid), consumed), true, 'Expected valid code consumption');

  reopen();
  assert.equal(isDeepStrictEqual(await check(valid), denied), true, 'Expected replay rejection');
  assert.equal(isDeepStrictEqual(await check(valid), limited), true, 'Expected shared quota rejection');
  assertNoStoredMarkers(markers);
  assertSideEffects(['issued', 'consumed', 'failed'], secrets);
});

test('issued code is bound to the approved device key and signed scope, then consumed once', async t => {
  const { key, issue, check, reopen, assertSideEffects } = fixture(t);
  const { receipt, nonce } = await issue({ rotateDuringBody: true });
  const wrongKey = deviceKey();
  const invalid = [signedCheck(receipt, wrongKey), ...[
    { id: 'fixture-device-b' }, { siteId: 'wrong-site' }, { organizationId: 'wrong-organization' },
  ].map(overrides => signedCheck(receipt, key, overrides))];
  for (const body of invalid) assert.deepEqual(await check(body), denied);
  const valid = signedCheck(receipt, key);
  reopen();
  assert.deepEqual(await check(valid), consumed);
  t.mock.timers.tick(60_000);
  assert.deepEqual(await check(valid), denied);
  assertSideEffects(['issued', 'failed', 'failed', 'failed', 'failed', 'consumed', 'failed'],
    [nonce, receipt.code, ...[...invalid, valid].flatMap(body => [body.publicKey, body.signature])]);
});

test('five attempts share quota across reopen and 429 leaves a valid code unused', async t => {
  const { key, issue, check, reopen, assertSideEffects } = fixture(t);
  const { receipt, nonce } = await issue();
  const valid = signedCheck(receipt, key);
  const wrong = signedCheck(receipt, key, { id: 'fixture-device-b' });
  const attempt = (body, host) => check(body, { 'x-forwarded-for': `192.0.2.${host}` });
  for (let host = 1; host <= 5; host++) {
    if (host === 4) reopen();
    assert.deepEqual(await attempt(wrong, host), denied);
  }
  reopen();
  assert.deepEqual(await attempt(valid, 6), limited);
  t.mock.timers.tick(59_999);
  assert.deepEqual(await attempt(valid, 7), limited);
  t.mock.timers.tick(1);
  assert.deepEqual(await attempt(valid, 8), consumed);
  assertSideEffects(['issued', ...Array(5).fill('failed'), 'consumed'],
    [nonce, receipt.code, valid.publicKey, valid.signature, wrong.signature]);
});

for (const [offset, expected] of [[-1, consumed], [0, denied]]) {
  test(`signed code check at expiry offset ${offset}ms`, async t => {
    const { key, issue, check, assertSideEffects } = fixture(t);
    const { receipt, nonce } = await issue();
    const body = signedCheck(receipt, key);
    t.mock.timers.tick(lifetime + offset);
    assert.deepEqual(await check(body), expected);
    assertSideEffects(['issued', offset < 0 ? 'consumed' : 'failed'],
      [nonce, receipt.code, body.publicKey, body.signature]);
  });
}
