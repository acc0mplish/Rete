import assert from 'node:assert/strict';
import { generateKeyPairSync } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { validateConfig } from './server/config.mjs';
import { createEnrollmentCodeLimiter, enrollmentCodeRoutes } from './server/enrollment-code.mjs';
import { headers, RequestError, target } from './server/http.mjs';

const issuePath = '/api/management/enrollment-codes/asset';
const checkPath = '/api/development/v1/enrollment-code-check';
const origin = 'https://console.localhost:9443';
const revision = 'a'.repeat(64);
const issueBody = { revision, verifiedAt: '2026-01-01T00:00:00.000Z' };
const enrollmentCodesCurrent = () => true;

function database(t) {
  const dir = mkdtempSync(join(tmpdir(), 'rete-enrollment-limit-'));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return join(dir, 'test.sqlite');
}

function installBody() {
  const { publicKey } = generateKeyPairSync('ed25519');
  return {
    id: 'asset', organizationId: 'org', siteId: 'site', revision, code: '1'.repeat(32),
    publicKey: publicKey.export({ type: 'spki', format: 'der' }).toString('base64url'),
    signature: Buffer.alloc(64).toString('base64url'),
  };
}

async function exchange(routes, url, { method = 'POST', body, fields = {}, raw } = {}) {
  let read = false;
  const req = Object.assign(Readable.from((function* () {
    read = true;
    yield Buffer.from(raw ?? JSON.stringify(body ?? {}));
  })()), {
    url, method, headers: { 'content-type': 'application/json', ...fields },
  });
  req.headersDistinct = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, [value]]));
  const response = { read: () => read, headers: {} };
  const res = {
    setHeader: (name, value) => { response.headers[name] = value; },
    writeHead: status => { response.status = status; },
    end: payload => { response.body = JSON.parse(payload); },
  };
  headers(res);
  try {
    await routes(target(req).path)(req, res);
  } catch (error) {
    if (!(error instanceof RequestError)) throw new Error('Unexpected route failure');
    response.status = error.status;
    response.body = { code: error.code };
  }
  return response;
}

function expect(response, status, code) {
  assert.equal(response.status, status);
  assert.equal(response.headers['Cache-Control'], 'no-store');
  if (status !== 429) {
    assert.equal(Object.keys(response.headers).some(name => name.toLowerCase() === 'retry-after'), false);
  }
  if (code) assert.equal(response.body.code === code, true, 'Expected fixed error code');
}

test('optional switch accepts booleans only', () => {
  const config = {
    origin, reportPort: 9444, tls: { cert: '/cert', key: '/key', deviceCa: '/ca' },
    db: '/db', ui: '/ui', organization: { id: 'org', label: 'Org' },
    oidc: { issuer: 'https://localhost:9445', clientId: 'test', clientSecret: 'fixture', ca: '/ca' },
    sites: [], members: [], devices: [],
  };
  for (const valid of [config, { ...config, developmentEnrollmentCodes: true },
    { ...config, developmentEnrollmentCodes: false }]) validateConfig(valid);
  for (const value of [null, 1, 'true', undefined]) {
    assert.throws(() => validateConfig({ ...config, developmentEnrollmentCodes: value }),
      /Invalid configuration: developmentEnrollmentCodes/);
  }
});

test('disabled paths and unsupported methods read no body and charge no attempts', async () => {
  const limiter = { take: () => assert.fail('Unexpected charge') };
  const disabled = enrollmentCodeRoutes({ enrollmentCodesCurrent: () => false }, origin, undefined);
  const stale = enrollmentCodeRoutes({ enrollmentCodesCurrent: () => false }, origin, limiter);
  const enabled = enrollmentCodeRoutes({ enrollmentCodesCurrent }, origin, limiter);
  for (const path of [issuePath, checkPath]) {
    for (const response of [await exchange(disabled, path), await exchange(stale, path),
      await exchange(enabled, path, { method: 'GET' })]) {
      expect(response, 404, 'not-found');
      assert.equal(response.read(), false);
    }
  }
});

test('generation change before quota reservation leaves the bucket untouched', async t => {
  const path = database(t);
  const limiter = createEnrollmentCodeLimiter(path, () => 100_000);
  t.after(limiter.close);
  const db = new DatabaseSync(path);
  t.after(() => db.close());
  const bucket = db.prepare('SELECT * FROM development_enrollment_rate_limit');
  let checks = 0;
  const routes = enrollmentCodeRoutes({
    enrollmentCodesCurrent() {
      if (++checks === 1) return true;
      assert.throws(() => db.exec('BEGIN IMMEDIATE'), /database is locked/);
      return false;
    },
  }, origin, limiter);
  const response = await exchange(routes, checkPath, { raw: '{' });
  expect(response, 404, 'not-found');
  assert.equal(response.read(), false);
  assert.equal(checks, 2);
  assert.deepEqual(bucket.all(), []);
  assert.equal(limiter.take(enrollmentCodesCurrent), true);
});

test('installation preserves not-found when disabled during body read', async t => {
  const limiter = createEnrollmentCodeLimiter(database(t));
  t.after(limiter.close);
  const routes = enrollmentCodeRoutes({
    enrollmentCodesCurrent,
    checkEnrollmentCode() { throw new RequestError(404, 'not-found'); },
  }, origin, limiter);
  expect(await exchange(routes, checkPath, { body: installBody() }), 404, 'not-found');
});

test('issuance requires session, administrator scope and exact origin, and rechecks after reading', async () => {
  const sessionRevision = 'b'.repeat(32);
  let calls = 0;
  let rechecks = 0;
  const registry = { enrollmentCodesCurrent, issueEnrollmentCode: () => { calls++; return {}; } };
  const routes = enrollmentCodeRoutes(registry, origin, {}, req => {
    rechecks++;
    if (!req.headers.cookie) throw new RequestError(401, 'unauthenticated');
    if (req.headers['x-rete-scope-revision'] !== 'current' || rechecks === 2) {
      throw new RequestError(403, 'forbidden');
    }
    return {};
  }, { sessionRevision: () => sessionRevision });
  const fields = {
    origin, cookie: 'fixture', 'x-rete-scope-revision': 'current',
    'x-rete-session-revision': sessionRevision,
  };
  expect(await exchange(routes, issuePath, { body: issueBody }), 401, 'unauthenticated');
  rechecks = 0;
  expect(await exchange(routes, issuePath, { body: issueBody, fields: { ...fields, origin: 'null' } }), 403, 'forbidden');
  rechecks = 0;
  expect(await exchange(routes, issuePath + '?', { body: issueBody, fields }), 400, 'invalid-enrollment-code');
  rechecks = 0;
  expect(await exchange(routes, issuePath, { body: issueBody, fields }), 403, 'forbidden');
  assert.equal(rechecks, 2);
  assert.equal(calls, 0);
});

test('installation rejects credentials and malformed input and masks failures before quota rejects the sixth request', async t => {
  const limiter = createEnrollmentCodeLimiter(database(t), () => 100_000);
  t.after(limiter.close);
  let calls = 0;
  const registry = {
    enrollmentCodesCurrent,
    checkEnrollmentCode() {
      calls++;
      if (calls === 1) throw new RequestError(403, 'private-detail');
      throw new Error('private-detail');
    },
  };
  const routes = enrollmentCodeRoutes(registry, origin, limiter);
  for (const [url, options, status, code] of [
    [checkPath, { fields: { authorization: 'fixture' } }, 403, 'forbidden'],
    [checkPath + '?', {}, 400, 'invalid-enrollment-code'],
    [checkPath, { raw: '{' }, 400, 'invalid-enrollment-code'],
    [checkPath, { body: installBody() }, 403, 'forbidden'],
    [checkPath, { body: installBody() }, 503, 'unavailable'],
  ]) {
    expect(await exchange(routes, url, options), status, code);
  }
  const limited = await exchange(routes, checkPath, { fields: { 'x-forwarded-for': '192.0.2.7' } });
  expect(limited, 429, 'rate-limited');
  assert.equal(limited.headers['Retry-After'], '60');
  assert.equal(limited.read(), false);
  assert.equal(calls, 2);
});

test('quota storage and clock failures leave enrollment untouched and allow a repaired retry', async t => {
  const table = 'development_enrollment_rate_limit';
  const faults = [
    ['ignored insert', 'BEFORE INSERT', 'SELECT RAISE(IGNORE)', false],
    ['ignored update', 'BEFORE UPDATE', 'SELECT RAISE(IGNORE)'],
    ['deleted insert', 'AFTER INSERT', `DELETE FROM ${table}`, false],
    ['deleted update', 'AFTER UPDATE', `DELETE FROM ${table}`],
    ['changed attempts', 'AFTER UPDATE', `UPDATE ${table} SET attempts = '[99000]'`],
    ['changed observation', 'AFTER UPDATE', `UPDATE ${table} SET observed_at = 100001`],
    ['aborted write', 'BEFORE UPDATE', "SELECT RAISE(ABORT, 'fixture failure')"],
  ];
  const invalidStates = [
    [-1, '[0]'], [Number.MAX_SAFE_INTEGER + 1, '[99000]'],
    [99_000, '{'], [99_000, '{}'], [99_000, '[]'],
    [99_000, '[99000,99000,99000,99000,99000,99000]'],
    [99_000, '[99000,98000]'], [99_000, '[-1]'], [99_000, '[98999.5]'],
    [99_000, '["99000"]'], [99_000, '[99001]'], [99_000, '[39000]'],
    [99_000, '[ 99000 ]'],
  ];
  const cases = [
    ...faults.map(([name, event, statement, seed = true]) => [name, ({ db }) => {
      db.exec(`CREATE TRIGGER fault ${event} ON ${table} BEGIN ${statement}; END`);
      return () => db.exec('DROP TRIGGER fault');
    }, seed]),
    ...invalidStates.map(([observedAt, attempts]) => [
      `invalid stored state ${observedAt} ${attempts}`,
      ({ write }) => {
        write.run(observedAt, attempts);
        return () => write.run(99_000, '[99000]');
      }, true,
    ]),
    ...[-1, 99_999.5, NaN, Infinity, Number.MAX_SAFE_INTEGER + 1, '100000'].map(value => [
      `invalid ${typeof value} clock ${value}`,
      ({ setTime }) => {
        setTime(value);
        return () => setTime(100_000);
      }, true,
    ]),
  ];
  for (const [name, inject, seed] of cases) {
    await t.test(name, async t => {
      const path = database(t);
      let time = 100_000;
      const limiter = createEnrollmentCodeLimiter(path, () => time);
      t.after(limiter.close);
      const db = new DatabaseSync(path);
      t.after(() => db.close());
      const rows = db.prepare(`SELECT CAST(observed_at AS TEXT) AS observed_at, attempts FROM ${table}`);
      const write = db.prepare(`UPDATE ${table} SET observed_at = ?, attempts = ?`);
      if (seed) db.prepare(`INSERT INTO ${table} VALUES (1, ?, ?)`).run(99_000, '[99000]');
      const repair = inject({ db, write, setTime: value => { time = value; } });
      const before = rows.all();
      let consumed = 0;
      const routes = enrollmentCodeRoutes({
        enrollmentCodesCurrent,
        checkEnrollmentCode() { consumed++; return { consumed: true }; },
      }, origin, limiter);
      const body = installBody();
      const failed = await exchange(routes, checkPath, { body });
      expect(failed, 503, 'unavailable');
      assert.deepEqual(failed.body, { code: 'unavailable' });
      assert.equal(failed.read(), false);
      assert.equal(consumed, 0);
      assert.deepEqual(rows.all(), before);

      repair();
      const retried = await exchange(routes, checkPath, { body });
      expect(retried, 200);
      assert.deepEqual(retried.body, { consumed: true });
      assert.equal(retried.read(), true);
      assert.equal(consumed, 1);
      assert.deepEqual(rows.all().map(({ observed_at, attempts }) => [observed_at, attempts]), [
        ['100000', seed ? '[99000,100000]' : '[100000]'],
      ]);
    });
  }
});

test('six overlapping requests share one bucket and exact rolling expiry survives restart and rollback', async t => {
  const path = database(t);
  let time = 100_000;
  let limiter = createEnrollmentCodeLimiter(path, () => time);
  t.after(() => limiter?.close());
  const routes = enrollmentCodeRoutes({ enrollmentCodesCurrent, checkEnrollmentCode: () => ({ consumed: true }) }, origin, limiter);
  const responses = await Promise.all(Array.from({ length: 6 }, (_, index) =>
    exchange(routes, checkPath, { body: installBody(), fields: { 'x-forwarded-for': `192.0.2.${index}` } })));
  assert.deepEqual(responses.map(response => response.status), [200, 200, 200, 200, 200, 429]);
  assert.equal(Object.keys(responses[0].body).length === 1 && responses[0].body.consumed === true, true);
  limiter.close();
  limiter = undefined;
  time = 90_000;
  limiter = createEnrollmentCodeLimiter(path, () => time);
  assert.equal(limiter.take(enrollmentCodesCurrent), false);
  time = 159_999;
  assert.equal(limiter.take(enrollmentCodesCurrent), false);
  time = 160_000;
  assert.equal(limiter.take(enrollmentCodesCurrent), true);
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare('SELECT * FROM development_enrollment_rate_limit').all();
    assert.equal(rows.length, 1);
    assert.equal(rows[0].attempts === '[160000]', true);
  } finally {
    db.close();
  }
});

test('separate check routes share a persistent rolling quota across forwarded addresses', async t => {
  const path = database(t);
  let time = 100_000;
  let calls = 0;
  const registry = {
    enrollmentCodesCurrent,
    checkEnrollmentCode() { calls++; return { consumed: true }; },
  };
  const limiters = [];
  t.after(() => {
    for (const limiter of limiters) limiter.close();
  });
  function openRoute() {
    const limiter = createEnrollmentCodeLimiter(path, () => time);
    limiters.push(limiter);
    return enrollmentCodeRoutes(registry, origin, limiter);
  }

  let routes = [openRoute(), openRoute()];
  const body = installBody();
  let address = 0;
  async function check(route, allowed, retryAfter) {
    const callsBefore = calls;
    const ip = `192.0.2.${++address}`;
    const response = await exchange(route, checkPath, {
      body, fields: { forwarded: `for=${ip}`, 'x-forwarded-for': ip },
    });
    expect(response, allowed ? 200 : 429, allowed ? undefined : 'rate-limited');
    if (!allowed) assert.equal(response.headers['Retry-After'], retryAfter);
    assert.equal(response.read(), allowed);
    assert.equal(calls, callsBefore + Number(allowed));
  }

  for (let index = 0; index < 5; index++) {
    time = 100_000 + index * 1_000;
    await check(routes[index % 2], true);
  }
  await check(routes[1], false, '56');
  time++;
  await check(routes[0], false, '56');

  for (const limiter of limiters.splice(0)) limiter.close();
  time = 90_000;
  routes = [openRoute(), openRoute()];
  await check(routes[0], false, '60');

  for (let index = 0; index < 5; index++) {
    time = 159_999 + index * 1_000;
    await check(routes[0], false, '1');
    time++;
    await check(routes[1], true);
    await check(routes[0], false, index < 4 ? '1' : '56');
  }
});

const statusPath = '/api/management/enrollment-code-status/asset';

test('status GET requires enabled current configuration and an exact path', async () => {
  const registry = { enrollmentCodesCurrent, enrollmentCodeStatus: () => assert.fail('Unexpected lookup') };
  const authorize = () => assert.fail('Unexpected authorization');
  const disabled = enrollmentCodeRoutes(registry, origin, undefined, authorize);
  const stale = enrollmentCodeRoutes({ ...registry, enrollmentCodesCurrent: () => false }, origin, {}, authorize);
  const enabled = enrollmentCodeRoutes(registry, origin, {}, authorize);
  for (const [routes, path, method] of [
    [disabled, statusPath, 'GET'],
    [stale, statusPath, 'GET'],
    [enabled, statusPath, 'POST'],
    [enabled, statusPath + '/', 'GET'],
    [enabled, statusPath.replace('/asset', '/%61sset'), 'GET'],
    [enabled, statusPath.slice(0, -'asset'.length), 'GET'],
  ]) {
    const response = await exchange(routes, path, { method });
    expect(response, 404, 'not-found');
    assert.equal(response.read(), false);
  }
});

test('status GET admits current admin session only and rejects query or framed body', async () => {
  const admin = { id: 'admin' };
  const receipt = { id: 'asset', scopeRevision: 'current', state: 'none' };
  const calls = [];
  const registry = {
    enrollmentCodesCurrent,
    enrollmentCodeStatus(member, id) {
      calls.push([member, id]);
      return receipt;
    },
  };
  const routes = enrollmentCodeRoutes(registry, origin, {}, req => {
    if (!req.headers.cookie) throw new RequestError(401, 'unauthenticated');
    if (req.headers.cookie !== 'admin' || req.headers['x-rete-scope-revision'] !== 'current') {
      throw new RequestError(403, 'forbidden');
    }
    return admin;
  });
  const fields = { cookie: 'admin', 'x-rete-scope-revision': 'current' };
  for (const [path, headers, status, code] of [
    [statusPath, {}, 401, 'unauthenticated'],
    [statusPath, { ...fields, authorization: 'Bearer ' + 'a'.repeat(64) }, 401, 'unauthenticated'],
    [statusPath, { ...fields, cookie: 'viewer' }, 403, 'forbidden'],
    [statusPath, { ...fields, 'x-rete-scope-revision': 'stale' }, 403, 'forbidden'],
    [statusPath + '?', fields, 400, 'invalid-enrollment-code'],
    [statusPath, { ...fields, 'content-length': '2' }, 400, 'invalid-enrollment-code'],
    [statusPath, { ...fields, 'transfer-encoding': 'chunked' }, 400, 'invalid-enrollment-code'],
  ]) {
    const response = await exchange(routes, path, { method: 'GET', fields: headers });
    expect(response, status, code);
    assert.equal(response.read(), false);
  }
  const response = await exchange(routes, statusPath, { method: 'GET', fields });
  expect(response, 200);
  assert.equal(response.read(), false);
  assert.deepEqual(response.body, receipt);
  assert.deepEqual(calls, [[admin, 'asset']]);
});

const summaryPath = '/api/management/enrollment-code-summary';

test('summary matches only its exact path and requires current development GET', async () => {
  const authorize = () => assert.fail('Unexpected authorization');
  const registry = { enrollmentCodesCurrent };
  const limiter = { take: () => assert.fail('Unexpected charge') };
  const enabled = enrollmentCodeRoutes(registry, origin, limiter, authorize);
  assert.equal(enabled(summaryPath + '/'), null);
  assert.equal(enabled(summaryPath.replace('summary', '%73ummary')), null);
  const disabled = enrollmentCodeRoutes(registry, origin, undefined, authorize);
  const stale = enrollmentCodeRoutes({ enrollmentCodesCurrent: () => false }, origin, limiter, authorize);
  for (const [routes, method] of [[disabled, 'GET'], [stale, 'GET'], [enabled, 'POST'], [enabled, 'HEAD']]) {
    const response = await exchange(routes, summaryPath + '?device=asset', { method });
    expect(response, 404, 'not-found');
    assert.equal(response.read(), false);
  }
});

test('summary authorizes current administrators and validates ordered IDs and body framing', async () => {
  const admin = { id: 'admin' };
  const fields = { cookie: 'admin', 'x-rete-scope-revision': revision };
  const calls = [];
  const registry = {
    enrollmentCodesCurrent,
    enrollmentCodeSummary(member, ids) {
      calls.push([member, ids]);
      return {
        scopeRevision: revision, organizationId: 'org', asOf: '2026-01-01T00:00:00.000Z',
        items: ids.map(id => ({ id, siteId: 'site', state: 'unavailable' })),
      };
    },
  };
  const routes = enrollmentCodeRoutes(registry, origin, { take: () => assert.fail('Unexpected charge') }, req => {
    if (!req.headers.cookie) throw new RequestError(401, 'unauthenticated');
    if (req.headers.cookie !== 'admin' || req.headers['x-rete-scope-revision'] !== revision) {
      throw new RequestError(403, 'forbidden');
    }
    return admin;
  });
  const ids = Array.from({ length: 20 }, (_, index) => `asset-${20 - index}`);
  const query = '?' + ids.map(id => `device=${id}`).join('&');
  for (const [suffix, requestFields, status, code] of [
    ['?device=asset', {}, 401, 'unauthenticated'],
    ['?device=asset', { ...fields, authorization: `Bearer ${revision}` }, 401, 'unauthenticated'],
    ['?device=asset', { ...fields, cookie: 'viewer' }, 403, 'forbidden'],
    ['?device=asset', { ...fields, 'x-rete-scope-revision': 'stale' }, 403, 'forbidden'],
    ...['', '?', '?device=', '?device=a&device=%61', '?device=a&site=site', '?device=a%2Fb',
      '?device=a%0A', `?device=${'a'.repeat(65)}`, query + '&device=extra'].map(suffix =>
      [suffix, fields, 400, 'invalid-enrollment-code']),
    ['?device=asset', { ...fields, 'content-length': '2' }, 400, 'invalid-enrollment-code'],
    ['?device=asset', { ...fields, 'transfer-encoding': 'chunked' }, 400, 'invalid-enrollment-code'],
  ]) {
    const response = await exchange(routes, summaryPath + suffix, { method: 'GET', fields: requestFields });
    expect(response, status, code);
    assert.equal(response.read(), false);
  }
  assert.deepEqual(calls, []);
  const response = await exchange(routes, summaryPath + query, {
    method: 'GET', fields: { ...fields, 'content-length': '0' },
  });
  expect(response, 200);
  assert.equal(response.read(), false);
  assert.deepEqual(calls, [[admin, ids]]);
  assert.deepEqual(response.body, {
    scopeRevision: revision, organizationId: 'org', asOf: '2026-01-01T00:00:00.000Z',
    items: ids.map(id => ({ id, siteId: 'site', state: 'unavailable' })),
  });
});

test('summary preserves registry access failures and masks internal errors', async () => {
  for (const [error, status, code] of [
    [new RequestError(401, 'private-detail'), 401, 'unauthenticated'],
    [new RequestError(403, 'private-detail'), 403, 'forbidden'],
    [new RequestError(404, 'private-detail'), 404, 'not-found'],
    [new RequestError(503, 'private-detail'), 503, 'unavailable'],
    [new Error('private-detail'), 503, 'unavailable'],
  ]) {
    const routes = enrollmentCodeRoutes({
      enrollmentCodesCurrent,
      enrollmentCodeSummary() { throw error; },
    }, origin, {}, () => ({ id: 'admin' }));
    const response = await exchange(routes, summaryPath + '?device=asset', { method: 'GET' });
    expect(response, status, code);
    assert.deepEqual(response.body, { code });
  }
});
