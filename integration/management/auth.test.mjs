import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { createHash, generateKeyPairSync, sign } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer } from 'node:https';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { performance } from 'node:perf_hooks';
import { Readable } from 'node:stream';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import { test } from 'node:test';
import { createAuth } from './auth.mjs';
import { connections } from './console/connections.mjs';
import { actorKey, openConsoleGateway } from './console/gateway.mjs';

const origin = 'https://console.localhost:9443';

async function fixture(t, { policy = {}, afterAuthStart, withViewer = false } = {}) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-auth-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cert = join(directory, 'ca.pem');
  const key = join(directory, 'key.pem');
  execFileSync('openssl', [
    'req', '-x509', '-newkey', 'rsa:2048', '-nodes', '-days', '1',
    '-subj', '/CN=localhost', '-addext', 'subjectAltName=DNS:localhost',
    '-keyout', key, '-out', cert,
  ], { stdio: 'ignore' });
  const originalCAs = getCACertificates('default');
  t.after(() => setDefaultCACertificates(originalCAs));
  const { privateKey, publicKey } = generateKeyPairSync('rsa', { modulusLength: 2048 });
  const jwk = { ...publicKey.export({ format: 'jwk' }), kid: 'test', alg: 'RS256' };
  const codes = new Map();
  let issuer;
  let exchanges = 0;
  const server = createServer({ cert: await readFile(cert), key: await readFile(key) }, async (req, res) => {
    const reply = (status, body) => res.writeHead(status, {
      'Content-Type': 'application/json',
    }).end(JSON.stringify(body));
    if (req.url === '/.well-known/openid-configuration') {
      return reply(200, {
        issuer,
        authorization_endpoint: issuer + '/authorize',
        token_endpoint: issuer + '/token',
        jwks_uri: issuer + '/jwks',
        response_types_supported: ['code'],
        subject_types_supported: ['public'],
        id_token_signing_alg_values_supported: ['RS256'],
        code_challenge_methods_supported: ['S256'],
        token_endpoint_auth_methods_supported: ['client_secret_basic'],
      });
    }
    if (req.url === '/jwks') return reply(200, { keys: [jwk] });
    if (req.url !== '/token') return reply(404, {});

    exchanges++;
    let body = '';
    for await (const chunk of req) body += chunk;
    const form = new URLSearchParams(body);
    const grant = codes.get(form.get('code'));
    codes.delete(form.get('code'));
    const [scheme, credentials] = (req.headers.authorization ?? '').split(' ');
    const basic = scheme === 'Basic' && credentials
      ? Buffer.from(credentials, 'base64').toString().split(':').map(decodeURIComponent)
      : [];
    const challenge = createHash('sha256').update(form.get('code_verifier') ?? '').digest('base64url');
    if (!grant || basic.length !== 2 || basic[0] !== 'test-console' || basic[1] !== 'test-secret' || form.has('client_secret')
      || form.get('redirect_uri') !== origin + '/auth/callback' || challenge !== grant.challenge) {
      return reply(400, { error: 'invalid_grant', error_description: 'private provider diagnostic' });
    }

    await grant.beforeReply?.();
    const now = Math.floor(Date.now() / 1000);
    const encode = (data) => Buffer.from(JSON.stringify(data)).toString('base64url');
    const input = encode({ alg: 'RS256', kid: 'test' }) + '.' + encode({
      iss: grant.issuer ?? issuer, sub: grant.subject, aud: 'test-console',
      iat: now, exp: now + 120, nonce: grant.nonce,
      ...grant.claims,
    });
    const signature = sign('sha256', Buffer.from(input), privateKey);
    if (grant.tamper) signature[0] ^= 1;
    reply(200, {
      access_token: 'test-access-token',
      token_type: 'Bearer',
      id_token: input + '.' + signature.toString('base64url'),
    });
  });
  server.listen(0, '127.0.0.1');
  t.after(() => {
    server.closeAllConnections();
    return new Promise((resolve) => server.close(resolve));
  });
  await once(server, 'listening');
  issuer = `https://localhost:${server.address().port}`;
  const configuredMember = { issuer, subject: 'u1', id: 'm1', role: 'admin' };
  const config = {
    origin,
    oidc: { issuer, ca: cert, clientId: 'test-console', clientSecret: 'test-secret', ...policy },
    members: [configuredMember],
  };
  if (withViewer) config.members.push({ issuer, subject: 'u2', id: 'm2', role: 'viewer' });
  const pendingAuth = createAuth(config);
  afterAuthStart?.(config.oidc);
  const auth = await pendingAuth;

  async function begin(cookie) {
    const response = await request(auth, 'GET', '/auth/login', cookie && { cookie });
    assert.equal(response.status, 302);
    const params = new URL(response.headers.location).searchParams;
    assert.equal(params.get('response_type'), 'code');
    assert.equal(params.get('scope'), 'openid');
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('redirect_uri'), origin + '/auth/callback');
    const browser = checkCookie(response.headers['set-cookie'], '__Host-rete-flow', 300);
    return { browser, params };
  }

  function grant(flow, code, options = {}) {
    codes.set(code, {
      subject: 'u1', nonce: flow.params.get('nonce'),
      challenge: flow.params.get('code_challenge'), ...options,
    });
    return '/auth/callback?' + new URLSearchParams({ state: flow.params.get('state'), code });
  }

  return { auth, begin, grant, config, configuredMember, exchanges: () => exchanges };
}

function checkCookie(value, name, time) {
  const [pair, ...attributes] = value.split('; ');
  assert.ok(new RegExp(`^${name}=[A-Za-z0-9_-]{43}$`).test(pair), 'cookie pair format');
  const expectedAttributes = [
    `Max-Age=${time}`, 'Path=/', 'Secure', 'HttpOnly', 'SameSite=Lax',
  ];
  assert.ok(attributes.length === expectedAttributes.length
    && expectedAttributes.every(attribute => attributes.includes(attribute)), 'cookie attributes');
  return pair;
}

function incoming(method, url, headers = {}, encrypted = true) {
  const headersDistinct = Object.fromEntries(Object.entries(headers)
    .map(([name, value]) => [name, Array.isArray(value) ? value : [value]]));
  const rawHeaders = Object.entries(headersDistinct)
    .flatMap(([name, values]) => values.flatMap(value => [name, value]));
  const joinedHeaders = Object.fromEntries(Object.entries(headersDistinct)
    .map(([name, values]) => [name, values.join(', ')]));
  return { method, url, headers: joinedHeaders, headersDistinct, rawHeaders, socket: { encrypted } };
}

async function request(auth, method, url, headers, encrypted) {
  const response = {
    headers: {},
    setHeader(name, value) { this.headers[name.toLowerCase()] = value; },
    writeHead(status, values = {}) {
      this.status = status;
      this.headersSent = true;
      for (const [name, value] of Object.entries(values)) this.setHeader(name, value);
      return this;
    },
    end(body = '') { this.body = body; },
  };
  response.handled = await auth.handle(incoming(method, url, headers, encrypted), response);
  return response;
}

function forbidden(response) {
  assert.equal(response.status, 403);
  assert.equal(response.headers['cache-control'], 'no-store');
  assert.match(response.headers['content-type'], /^text\/html; charset=utf-8$/);
  assert.match(response.body, /lang="ko".*href="\/auth\/login"/);
  assert.doesNotMatch(response.body, /private provider diagnostic|test-secret|test-access-token/);
  return response.body;
}

test('valid signed login, synchronous membership, origin-bound logout and revocation', async (t) => {
  const { auth, begin, grant, config, configuredMember } = await fixture(t);
  const flow = await begin();
  const result = await request(auth, 'GET', grant(flow, 'member-code'), { cookie: flow.browser });
  assert.equal(result.status, 302);
  assert.equal(result.headers.location, '/');
  const session = checkCookie(result.headers['set-cookie'][1], '__Host-rete-session', 1800);
  const browser = incoming('GET', '/', { cookie: session });
  assert.equal(auth.member(browser), configuredMember);
  assert.equal(auth.member(incoming('GET', '/', { cookie: session }, false)), null);
  assert.equal(auth.member(incoming('GET', '/', { cookie: `${session}; ${session}` })), null);
  config.members = [];
  assert.equal(auth.member(browser), null);
  config.members = [configuredMember];
  assert.equal(auth.member(browser), null);
  const fresh = signedIn(await mfaLogin({ auth, begin, grant }, 'restored-member'));
  const freshCookie = fresh.headers.cookie;
  assert.equal((await request(auth, 'GET', '/')).handled, false);
  forbidden(await request(auth, 'POST', '/auth/logout', { cookie: freshCookie }));
  assert.equal(auth.member(fresh), configuredMember);
  const logout = await request(auth, 'POST', '/auth/logout', { origin, cookie: freshCookie });
  assert.equal(logout.status, 204);
  assert.equal(logout.body, '');
  assert.equal(auth.member(fresh), null);
  assert.ok(logout.headers['set-cookie'].every((value) => value.includes('Max-Age=0')));
});

test('session revision guards logout across same-member logins and preserves pending flows', async (t) => {
  const { auth, begin, grant, config, configuredMember } = await fixture(t);
  const header = 'x-rete-session-revision';
  const inspect = (cookie, encrypted = true) => incoming('GET', '/api/management/me', { cookie }, encrypted);
  const logout = (cookie, revision, requestOrigin = origin, encrypted = true) => request(
    auth, 'POST', '/auth/logout', { origin: requestOrigin, ...(cookie && { cookie }), [header]: revision }, encrypted,
  );
  async function login(code, flow) {
    flow ??= await begin();
    const response = await request(auth, 'GET', grant(flow, code), { cookie: flow.browser });
    assert.equal(response.status, 302);
    assert.ok(response.headers[header] === undefined, 'login redirect omits session revision');
    return checkCookie(response.headers['set-cookie'][1], '__Host-rete-session', 1800);
  }
  function checkLogout(response, status) {
    assert.equal(response.status, status);
    assert.ok(response.headers['set-cookie'] === undefined, 'guarded logout must not overwrite cookies');
    assert.ok(response.headers[header] === undefined, 'logout omits session revision');
  }

  const removed = await login('removed-login');
  const removedRevision = auth.sessionRevision(inspect(removed));
  const pending = await begin();
  config.members = [];
  assert.ok(auth.sessionRevision(inspect(removed)) == null, 'current membership is required');
  checkLogout(await logout(`${removed}; ${pending.browser}`, removedRevision), 409);
  config.members = [configuredMember];
  assert.equal(auth.sessionRevision(inspect(removed)), null);

  const previous = await login('previous-login');
  const previousRevision = auth.sessionRevision(inspect(previous));
  assert.ok(typeof previousRevision === 'string' && /^[a-f0-9]{32}$/.test(previousRevision), 'revision format');
  const current = await login('current-login');
  const currentRevision = auth.sessionRevision(inspect(current));
  assert.ok(typeof currentRevision === 'string' && /^[a-f0-9]{32}$/.test(currentRevision), 'revision format');
  assert.ok(currentRevision !== previousRevision, 'same-member logins have distinct revisions');
  assert.ok(auth.sessionRevision(inspect(current)) === currentRevision, 'revision is stable');
  assert.ok(auth.sessionRevision(inspect(current, false)) == null, 'TLS is required');
  assert.ok(auth.sessionRevision(incoming('GET', '/api/management/me')) == null, 'session is required');

  const cookies = `${current}; ${pending.browser}`;
  checkLogout(await logout(cookies, currentRevision, 'https://other.localhost'), 403);
  checkLogout(await logout(cookies, currentRevision, origin, false), 403);
  checkLogout(await logout(cookies, [currentRevision, currentRevision]), 409);
  checkLogout(await logout(cookies, 'invalid-revision'), 409);
  checkLogout(await logout(cookies, previousRevision), 409);
  checkLogout(await logout(null, currentRevision), 409);
  assert.ok(auth.sessionRevision(inspect(current)) === currentRevision, 'rejections preserve current session');

  const delayedResponse = await logout(`${previous}; ${pending.browser}`, previousRevision);
  const newest = await login('pending-login', pending);
  checkLogout(delayedResponse, 204);
  assert.equal(delayedResponse.body, '');
  assert.ok(auth.sessionRevision(inspect(previous)) == null, 'matched session is revoked');
  assert.ok(auth.sessionRevision(inspect(current)) === currentRevision, 'another valid session survives');
  assert.equal(auth.member(inspect(newest)), configuredMember);
  checkLogout(await logout(previous, previousRevision), 409);

  t.mock.timers.enable({ apis: ['Date'], now: Date.now() });
  t.mock.timers.tick(1800 * 1000);
  checkLogout(await logout(current, currentRevision), 409);
  assert.ok(auth.sessionRevision(inspect(current)) == null, 'expired session has no revision');
});

test('callback is browser-bound and single-use, and rejected auth uses one generic response', async (t) => {
  const { auth, begin, grant, exchanges } = await fixture(t);
  const first = await begin();
  const second = await begin();
  const url = grant(first, 'member-code');
  const error = forbidden(await request(auth, 'GET', url, { cookie: second.browser }));
  assert.equal(forbidden(await request(auth, 'GET', url + '&state=duplicate', { cookie: first.browser })), error);
  assert.equal(exchanges(), 0);
  const results = await Promise.all([
    request(auth, 'GET', url, { cookie: first.browser }),
    request(auth, 'GET', url, { cookie: first.browser }),
  ]);
  assert.deepEqual(results.map(({ status }) => status).sort(), [302, 403]);
  assert.equal(exchanges(), 1);

  for (const [code, options] of [
    ['outside-code', { subject: 'outsider' }],
    ['bad-nonce-code', { nonce: 'unexpected' }],
    ['bad-signature-code', { tamper: true }],
    ['bad-pkce-code', { challenge: 'unexpected' }],
  ]) {
    const flow = await begin();
    const result = await request(auth, 'GET', grant(flow, code, options), { cookie: flow.browser });
    assert.equal(forbidden(result), error);
    assert.equal(result.headers['set-cookie'], undefined);
  }
});

test('flow and session expiry are enforced on the server', async (t) => {
  const { auth, begin, grant, exchanges } = await fixture(t);
  const oldFlow = await begin();
  const oldUrl = grant(oldFlow, 'old-code');
  const flow = await begin();
  const result = await request(auth, 'GET', grant(flow, 'session-code'), { cookie: flow.browser });
  const session = checkCookie(result.headers['set-cookie'][1], '__Host-rete-session', 1800);
  const browser = incoming('GET', '/', { cookie: session });
  const now = Date.now();
  const clock = t.mock.method(Date, 'now', () => now + 301_000);
  forbidden(await request(auth, 'GET', oldUrl, { cookie: oldFlow.browser }));
  assert.equal(exchanges(), 1);
  assert.ok(auth.member(browser));
  clock.mock.mockImplementation(() => now + 1_801_000);
  assert.equal(auth.member(browser), null);
});

test('session remaining time follows both clocks without increasing after rollback', async (t) => {
  const { auth, begin, grant } = await fixture(t);
  const wallStart = Date.now();
  let wall = wallStart;
  const monotonicStart = 100.25;
  let monotonic = monotonicStart;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);

  async function signIn(code) {
    const flow = await begin();
    const result = await request(auth, 'GET', grant(flow, code), { cookie: flow.browser });
    const cookie = checkCookie(result.headers['set-cookie'][1], '__Host-rete-session', 1800);
    return incoming('GET', '/api/management/me', { cookie });
  }

  const browser = await signIn('dual-clock-code');
  const monotonicExpiry = await signIn('monotonic-expiry-code');
  const wallExpiry = await signIn('wall-expiry-code');
  assert.ok(auth.sessionRemainingMs(browser) === 1_800_000, 'fresh session has 30 minutes');
  assert.equal(auth.sessionRemainingMs({ ...browser, socket: { encrypted: false } }), null);
  assert.equal(auth.sessionRemainingMs(incoming('GET', '/api/management/me')), null);

  wall = wallStart + 1_799_999;
  assert.ok(auth.sessionRemainingMs(browser) === 1, 'wall clock leaves one millisecond');
  assert.ok(auth.sessionRemainingMs(browser) === 1, 'repeated reads leave the deadline unchanged');
  wall++;
  assert.equal(auth.member(wallExpiry), null);
  assert.equal(auth.sessionRemainingMs(wallExpiry), null);

  wall = wallStart - 60_000;
  assert.ok(auth.sessionRemainingMs(browser) === 1, 'rollback cannot restore remaining time');
  monotonic += 0.5;
  assert.ok(auth.member(browser));
  monotonic += 0.5;
  assert.equal(auth.member(browser), null);
  assert.equal(auth.sessionRemainingMs(browser), null);

  monotonic = monotonicStart + 1_799_999;
  assert.ok(auth.member(monotonicExpiry));
  monotonic++;
  assert.equal(auth.member(monotonicExpiry), null);
  assert.equal(auth.sessionRemainingMs(monotonicExpiry), null);
});

async function mfaLogin({ auth, begin, grant }, code, options, { query, headers } = {}) {
  const flow = await begin();
  const url = grant(flow, code, options);
  return request(auth, 'GET', query ? url + '&' + new URLSearchParams(query) : url, {
    ...headers,
    cookie: headers?.cookie ? `${flow.browser}; ${headers.cookie}` : flow.browser,
  });
}

function signedIn(response) {
  assert.equal(response.status, 302);
  assert.equal(response.headers.location, '/');
  const cookie = checkCookie(response.headers['set-cookie'][1], '__Host-rete-session', 1800);
  return incoming('GET', '/api/management/me', { cookie });
}

function completeFlow(auth, flow, url, session) {
  const cookie = session ? `${flow.browser}; ${session}` : flow.browser;
  return request(auth, 'GET', url, { cookie });
}

async function logoutSession(auth, session) {
  const revision = auth.sessionRevision(session);
  assert.match(revision, /^[a-f0-9]{32}$/);
  const response = await request(auth, 'POST', '/auth/logout', {
    ...session.headers, origin, 'x-rete-session-revision': revision,
  });
  assert.equal(response.status, 204);
  assert.equal(auth.member(session), null);
}

function rejectedFlow(response) {
  forbidden(response);
  assert.equal(response.headers['set-cookie'], undefined);
}

test('a frozen wall clock cannot keep an independent login alive at five minutes', async (t) => {
  const { auth, begin, grant, exchanges } = await fixture(t);
  const wall = Date.now();
  const start = 100.25;
  let monotonic = start;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const flow = await begin();
  const url = grant(flow, 'frozen-wall');

  monotonic = start + 300_000;
  rejectedFlow(await completeFlow(auth, flow, url));
  assert.equal(exchanges(), 0);

  const fresh = await begin();
  assert.ok(auth.member(signedIn(await completeFlow(auth, fresh, grant(fresh, 'fresh-login')))));
  assert.equal(exchanges(), 1);
});

test('reauthentication expiring during token exchange preserves the original session', async (t) => {
  const setup = await fixture(t);
  const { auth, begin, grant, exchanges, configuredMember } = setup;
  const wall = Date.now();
  const start = 100.25;
  let monotonic = start;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const session = signedIn(await mfaLogin(setup, 'initial'));
  const revision = auth.sessionRevision(session);
  assert.match(revision, /^[a-f0-9]{32}$/);
  const { cookie } = session.headers;
  const flow = await begin(cookie);
  const url = grant(flow, 'expiring-reauthentication', {
    beforeReply() { monotonic = start + 300_000; },
  });

  monotonic = start + 299_999.5;
  const before = exchanges();
  const response = await completeFlow(auth, flow, url, cookie);
  assert.equal(exchanges(), before + 1);
  rejectedFlow(response);
  assert.equal(auth.member(session), configuredMember);
  assert.equal(auth.sessionRevision(session), revision);
});

test('admin MFA reauthentication expiring at issuance preserves the original session', async (t) => {
  const setup = await fixture(t, { policy: { requireAdminMfa: true } });
  const { auth, begin, grant, configuredMember } = setup;
  const wall = Date.now();
  const start = 100.25;
  let monotonic = start;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const claims = { amr: ['pwd', 'mfa'] };
  const session = signedIn(await mfaLogin(setup, 'initial-admin', { claims }));
  const revision = auth.sessionRevision(session);
  assert.match(revision, /^[a-f0-9]{32}$/);
  const { cookie } = session.headers;
  const flow = await begin(cookie);
  let roleReads = 0;
  const url = grant(flow, 'expiry-at-issuance', {
    claims,
    beforeReply() {
      Object.defineProperty(configuredMember, 'role', {
        get() {
          // First read validates the original session. Second checks MFA before issuance.
          if (++roleReads === 2) monotonic = start + 300_000;
          return 'admin';
        },
      });
    },
  });

  const response = await completeFlow(auth, flow, url, cookie);
  assert.equal(monotonic, start + 300_000);
  rejectedFlow(response);
  assert.equal(auth.member(session), configuredMember);
  assert.equal(auth.sessionRevision(session), revision);
});

test('an expired flow observed with wrong state stays expired after wall clock rollback', async (t) => {
  const { auth, begin, grant, exchanges } = await fixture(t);
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => 100.25);
  const flow = await begin();
  const url = grant(flow, 'expired-before-rollback');

  wall = start + 300_000;
  rejectedFlow(await completeFlow(auth, flow, '/auth/callback?state=wrong'));
  assert.equal(exchanges(), 0);

  wall = start;
  rejectedFlow(await completeFlow(auth, flow, url));
  assert.equal(exchanges(), 0);
});

test('wrong state leaves a flow usable just before both five-minute deadlines', async (t) => {
  const { auth, begin, grant, exchanges, configuredMember } = await fixture(t);
  const start = Date.now();
  const monotonicStart = 100.25;
  let wall = start;
  let monotonic = monotonicStart;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const flow = await begin();
  const url = grant(flow, 'last-valid-login');

  wall = start + 299_999;
  monotonic = monotonicStart + 299_999.5;
  rejectedFlow(await completeFlow(auth, flow, '/auth/callback?state=wrong'));
  assert.equal(exchanges(), 0);
  assert.equal(auth.member(signedIn(await completeFlow(auth, flow, url))), configuredMember);
  assert.equal(exchanges(), 1);
});

test('session-bound flows support reauthentication and account switching', async (t) => {
  const setup = await fixture(t, { withViewer: true });
  const { auth, begin, grant } = setup;
  let session = signedIn(await mfaLogin(setup, 'initial'));
  for (const [subject, memberId] of [['u1', 'm1'], ['u2', 'm2']]) {
    const previous = session;
    const flow = await begin(previous.headers.cookie);
    session = signedIn(await completeFlow(auth, flow, grant(flow, subject, { subject }), previous.headers.cookie));
    assert.equal(auth.member(session)?.id, memberId);
    assert.notEqual(session.headers.cookie, previous.headers.cookie);
    assert.equal(auth.member(previous), null);
  }
});

test('session-bound callbacks reject logout, replacement, missing and duplicate cookies before exchange', async (t) => {
  const setup = await fixture(t);
  const { auth, begin, grant, exchanges } = setup;
  const owner = signedIn(await mfaLogin(setup, 'owner'));
  const independent = signedIn(await mfaLogin(setup, 'independent'));
  const cookie = owner.headers.cookie;
  const assertRejected = async (flow, url, suppliedCookie, retryCookie = cookie) => {
    const before = exchanges();
    rejectedFlow(await completeFlow(auth, flow, url, suppliedCookie));
    rejectedFlow(await completeFlow(auth, flow, url, retryCookie));
    assert.equal(exchanges(), before);
  };

  for (const [code, suppliedCookie] of [['missing'], ['duplicate', `${cookie}; ${cookie}`]]) {
    const flow = await begin(cookie);
    await assertRejected(flow, grant(flow, code), suppliedCookie);
    assert.ok(auth.member(owner));
  }

  const replacedFlow = await begin(cookie);
  const replacement = signedIn(await mfaLogin(setup, 'replacement', undefined, { headers: owner.headers }));
  assert.equal(auth.member(owner), null);
  await assertRejected(
    replacedFlow, grant(replacedFlow, 'replaced'), replacement.headers.cookie, replacement.headers.cookie,
  );
  assert.ok(auth.member(replacement));

  const anonymousFlow = await begin();
  const loggedOutFlow = await begin(replacement.headers.cookie);
  await logoutSession(auth, replacement);
  await assertRejected(loggedOutFlow, grant(loggedOutFlow, 'logged-out'), undefined, replacement.headers.cookie);
  assert.ok(auth.member(independent));
  assert.ok(auth.member(signedIn(await completeFlow(auth, anonymousFlow, grant(anonymousFlow, 'anonymous')))));
});

test('session-bound callback cannot issue a session after logout during token exchange', async (t) => {
  const setup = await fixture(t);
  const { auth, begin, grant, exchanges } = setup;
  const session = signedIn(await mfaLogin(setup, 'initial'));
  const { cookie } = session.headers;
  const flow = await begin(cookie);
  const entered = Promise.withResolvers();
  const release = Promise.withResolvers();
  const url = grant(flow, 'in-flight', {
    beforeReply() {
      entered.resolve();
      return release.promise;
    },
  });
  const before = exchanges();
  const callback = completeFlow(auth, flow, url, cookie);
  try {
    await Promise.race([
      entered.promise,
      callback.then(() => assert.fail('callback completed before token exchange paused')),
    ]);
    await logoutSession(auth, session);
  } finally {
    release.resolve();
  }
  rejectedFlow(await callback);
  rejectedFlow(await completeFlow(auth, flow, url, cookie));
  assert.equal(exchanges(), before + 1);
});

test('a live session-bound flow rejects an expired session before token exchange', async (t) => {
  const setup = await fixture(t);
  const { auth, begin, grant, exchanges } = setup;
  const start = Date.now();
  let now = start;
  t.mock.method(Date, 'now', () => now);
  const session = signedIn(await mfaLogin(setup, 'initial'));
  const { cookie } = session.headers;
  now = start + 1_799_000;
  assert.ok(auth.member(session));
  const flow = await begin(cookie);
  const url = grant(flow, 'expired-session');
  now += 1_000;
  const before = exchanges();
  rejectedFlow(await completeFlow(auth, flow, url, cookie));
  rejectedFlow(await completeFlow(auth, flow, url, cookie));
  assert.equal(exchanges(), before);
  assert.equal(auth.member(session), null);
});

test('one cookie observing a removed member revokes every login for that subject', async (t) => {
  const setup = await fixture(t, { withViewer: true });
  const { auth, config, configuredMember } = setup;
  const viewerMember = config.members[1];
  const login = async (code, options) => signedIn(await mfaLogin(setup, code, options));
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, 'now', () => wall);
  const observed = await login('removed-observed');
  wall += 1_000;
  const sibling = await login('removed-sibling');
  const viewer = await login('removed-viewer', { subject: 'u2' });
  assert.equal(auth.member(observed), configuredMember);
  assert.equal(auth.member(sibling), configuredMember);

  config.members = [viewerMember];
  wall = start + 1_800_000;
  assert.equal(auth.member(observed), null, 'expired cookie still observes membership removal');
  config.members = [configuredMember, viewerMember];
  assert.equal(auth.member(sibling), null);
  assert.equal(auth.member(viewer), viewerMember);
});

test('observing an in-place member ID change revokes prior logins even after ID restoration', async (t) => {
  const setup = await fixture(t);
  const { auth, configuredMember } = setup;
  const first = signedIn(await mfaLogin(setup, 'before-id-change'));
  const second = signedIn(await mfaLogin(setup, 'before-id-change-sibling'));
  const originalId = configuredMember.id;
  configuredMember.id = 'reassigned';
  assert.equal(auth.sessionRevision(first), null);
  configuredMember.id = originalId;
  assert.equal(auth.member(first), null);
  assert.equal(auth.member(second), null);
  const fresh = signedIn(await mfaLogin(setup, 'after-id-restoration'));
  assert.equal(auth.member(fresh), configuredMember);
});

test('only a verified login callback revokes prior bindings on member ID reassignment', async (t) => {
  const setup = await fixture(t, { withViewer: true });
  const { auth, config, configuredMember } = setup;
  const viewerMember = config.members[1];
  const login = async (code, options) => signedIn(await mfaLogin(setup, code, options));
  const first = await login('before-callback');
  const second = await login('before-callback-sibling');
  const viewer = await login('callback-viewer', { subject: 'u2' });
  const reassigned = { ...configuredMember, id: 'reassigned' };

  config.members = [reassigned, viewerMember];
  forbidden(await mfaLogin(setup, 'unverified-reassignment', { tamper: true }));
  config.members = [configuredMember, viewerMember];
  assert.equal(auth.member(first), configuredMember);
  assert.equal(auth.member(second), configuredMember);

  config.members = [reassigned, viewerMember];
  const fresh = await login('verified-reassignment');
  config.members = [configuredMember, viewerMember];
  assert.equal(auth.member(first), null);
  assert.equal(auth.member(second), null);
  config.members = [reassigned, viewerMember];
  assert.equal(auth.member(fresh), reassigned);
  assert.equal(auth.member(viewer), viewerMember);
});

test('admin MFA requires exact evidence from a valid signed ID token for a registered identity', async (t) => {
  const harness = await fixture(t, {
    policy: { requireAdminMfa: true },
    afterAuthStart: (settings) => { settings.requireAdminMfa = false; },
  });
  const { auth, config, configuredMember } = harness;
  const wrongIssuer = 'https://other.localhost';
  config.members.push({ ...configuredMember, issuer: wrongIssuer, subject: 'other-issuer' });

  const approved = await mfaLogin(harness, 'approved', { claims: { amr: ['pwd', 'mfa'] } });
  assert.equal(auth.member(signedIn(approved)), configuredMember);

  const generic = forbidden(await request(auth, 'GET', '/auth/callback'));
  const validClaims = { amr: ['pwd', 'mfa'] };
  for (const [name, options, requestOptions] of [
    ['missing', {}],
    ['string', { claims: { amr: 'mfa' } }],
    ['object', { claims: { amr: { method: 'mfa' } } }],
    ['null', { claims: { amr: null } }],
    ['empty-array', { claims: { amr: [] } }],
    ['empty-entry', { claims: { amr: ['mfa', ''] } }],
    ['non-string-entry', { claims: { amr: ['mfa', 1] } }],
    ['mixed-case', { claims: { amr: ['Mfa'] } }],
    ['uppercase', { claims: { amr: ['MFA'] } }],
    ['padded', { claims: { amr: [' mfa '] } }],
    ['whitespace-entry', { claims: { amr: ['mfa', 'p wd'] } }],
    ['control-entry', { claims: { amr: ['mfa', 'pwd\u0000'] } }],
    ['methods-without-mfa', { claims: { amr: ['pwd', 'otp'] } }],
    ['acr-only', { claims: { acr: 'mfa' } }],
    ['query-only', {}, { query: { amr: 'mfa' } }],
    ['header-only', {}, { headers: { amr: 'mfa' } }],
    ['invalid-signature', { claims: validClaims, tamper: true }],
    ['wrong-token-issuer', { claims: validClaims, issuer: wrongIssuer }],
    ['membership-issuer-mismatch', { claims: validClaims, subject: 'other-issuer' }],
    ['unregistered-subject', { claims: validClaims, subject: 'outsider' }],
  ]) {
    await t.test(name, async () => {
      const rejected = await mfaLogin(harness, name, options, requestOptions);
      assert.equal(forbidden(rejected), generic);
      assert.equal(rejected.headers['set-cookie'], undefined);
    });
  }
});

test('active admin MFA allows viewers and revokes their non-MFA sessions on promotion', async (t) => {
  const harness = await fixture(t, { policy: { requireAdminMfa: true } });
  const { auth, config, configuredMember } = harness;
  configuredMember.role = 'viewer';
  const unchecked = signedIn(await mfaLogin(harness, 'viewer'));
  const checked = signedIn(await mfaLogin(harness, 'viewer-mfa', { claims: { amr: ['mfa'] } }));
  assert.equal(auth.member(unchecked), configuredMember);
  assert.ok(auth.sessionRevision(unchecked));
  const replacement = { ...configuredMember };
  config.members = [replacement];
  assert.equal(auth.member(unchecked), replacement);
  assert.equal(auth.member(checked), replacement);
  replacement.role = 'admin';
  assert.equal(auth.sessionRevision(unchecked), null);
  assert.equal(auth.member(unchecked), null);
  assert.equal(auth.sessionRemainingMs(unchecked), null);
  assert.equal(auth.member(checked), replacement);
  replacement.role = 'viewer';
  assert.equal(auth.member(unchecked), null);
  assert.equal(auth.member(checked), replacement);
});

test('omitted and false admin MFA policies preserve existing signed login behavior', async (t) => {
  for (const [name, policy] of [['omitted', {}], ['false', { requireAdminMfa: false }]]) {
    await t.test(name, async (t) => {
      const harness = await fixture(t, { policy });
      const { auth, config, configuredMember } = harness;
      config.oidc.requireAdminMfa = true;
      const browser = signedIn(await mfaLogin(harness, 'legacy-admin'));
      assert.equal(auth.member(browser), configuredMember);
    });
  }
});

test('createAuth rejects present non-boolean admin MFA policy values', async (t) => {
  const { config } = await fixture(t);
  for (const requireAdminMfa of [undefined, null, 'true', 'false', 0, 1, [], {}]) {
    await assert.rejects(createAuth({
      ...config, oidc: { ...config.oidc, requireAdminMfa },
    }), { message: '조직 로그인 설정을 초기화할 수 없습니다.' }, `policy ${typeof requireAdminMfa}: ${String(requireAdminMfa)}`);
  }
});

function myLoginsRequest(auth, browser) {
  return incoming('GET', '/api/management/my-logins', {
    cookie: browser.headers.cookie,
    'x-rete-session-revision': auth.sessionRevision(browser),
  });
}

test('my logins isolates accounts and uses login order across wall clock rollback', async (t) => {
  const setup = await fixture(t, { withViewer: true, policy: { requireAdminMfa: true } });
  const { auth } = setup;
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, 'now', () => wall);
  const login = async (code, subject = 'u1') =>
    signedIn(await mfaLogin(setup, code, { subject, claims: { amr: ['mfa'] } }));
  const current = await login('current');
  wall = start + 1_000;
  const first = await login('first');
  wall = start - 1_000;
  const latest = await login('latest');
  const auditEvents = [];
  const audit = (action, count) => auditEvents.push([action, count]);
  const me = myLoginsRequest(auth, current);

  const preview = auth.myLogins(me, null, audit);
  assert.match(preview.revision, /^[a-f0-9]{64}$/);
  assert.equal(preview.startedAt, new Date(start).toISOString());
  assert.equal(preview.otherCount, 2);
  assert.equal(preview.latestOtherAt, new Date(wall).toISOString());
  assert.equal(preview.revokedCount, 0);

  const viewer = await login('viewer', 'u2');
  const otherViewer = await login('viewer-other', 'u2');
  const viewerRequest = myLoginsRequest(auth, viewer);
  const viewerPreview = auth.myLogins(viewerRequest, null, audit);
  assert.equal(viewerPreview.otherCount, 1);
  assert.equal(auth.myLogins(me, null, audit).revision, preview.revision);
  assert.notEqual(auth.myLogins(myLoginsRequest(auth, first), null, audit).revision, preview.revision);

  const revoked = auth.myLogins(me, preview.revision, (action, count) => {
    assert.ok(auth.member(first));
    assert.ok(auth.member(latest));
    audit(action, count);
  });
  assert.deepEqual(revoked, {
    ...preview, revision: revoked.revision, otherCount: 0, latestOtherAt: null, revokedCount: 2,
  });
  assert.match(revoked.revision, /^[a-f0-9]{64}$/);
  assert.notEqual(revoked.revision, preview.revision);
  assert.equal(auth.member(first), null);
  assert.equal(auth.member(latest), null);
  assert.ok(auth.member(current));
  assert.ok(auth.member(incoming('GET', '/', { cookie: current.headers.cookie })));
  assert.ok(auth.member(viewer));
  assert.ok(auth.member(otherViewer));
  assert.equal(auth.myLogins(viewerRequest, viewerPreview.revision, audit).revokedCount, 1);
  assert.ok(auth.member(current));
  assert.ok(auth.member(viewer));
  assert.equal(auth.member(otherViewer), null);
  assert.deepEqual(auditEvents, [
    ['read', 2], ['read', 1], ['read', 2], ['read', 2], ['revoke', 2], ['revoke', 1],
  ]);
});

test('my logins samples both clocks once and bounds remaining time for every same-account session', async (t) => {
  const setup = await fixture(t);
  const { auth } = setup;
  const start = Date.now();
  let wall = start;
  let monotonic = 100;
  const wallClock = t.mock.method(Date, 'now', () => wall);
  const monotonicClock = t.mock.method(performance, 'now', () => monotonic);
  const current = signedIn(await mfaLogin(setup, 'clock-current'));
  const other = signedIn(await mfaLogin(setup, 'clock-other'));
  const me = myLoginsRequest(auth, current);
  wall += 1_799_999;
  wallClock.mock.resetCalls();
  monotonicClock.mock.resetCalls();
  assert.equal(auth.myLogins(me, null, () => {}).otherCount, 1);
  assert.equal(wallClock.mock.callCount(), 1);
  assert.equal(monotonicClock.mock.callCount(), 1);

  wall = start - 60_000;
  assert.equal(auth.sessionRemainingMs(current), 1);
  assert.equal(auth.sessionRemainingMs(other), 1);
  monotonic++;
  assert.equal(auth.member(current), null);
  assert.equal(auth.member(other), null);
});

test('my logins rejects stale confirmations even when the original target set returns', async (t) => {
  const setup = await fixture(t);
  const { auth } = setup;
  const start = Date.now();
  let wall = start;
  t.mock.method(Date, 'now', () => wall);
  const login = async (code, headers) =>
    signedIn(await mfaLogin(setup, code, {}, { headers }));
  const current = await login('generation-current');
  const target = await login('generation-target');
  const me = myLoginsRequest(auth, current);
  const noAudit = () => assert.fail('rejected operation must not audit');
  const stale = { status: 409, code: 'stale-logins' };
  const read = () => auth.myLogins(me, null, () => {});
  const stalePost = (revision, req = me) =>
    assert.throws(() => auth.myLogins(req, revision, noAudit), stale);

  const initial = read();
  const transient = await login('generation-transient');
  stalePost(initial.revision);
  const logout = await request(auth, 'POST', '/auth/logout', { ...transient.headers, origin });
  assert.equal(logout.status, 204);
  assert.ok(logout.headers['set-cookie']);
  assert.equal(auth.member(transient), null);
  stalePost(initial.revision);
  const afterLogout = read();
  assert.equal(afterLogout.otherCount, initial.otherCount);
  assert.equal(afterLogout.latestOtherAt, initial.latestOtherAt);

  wall = start - 60_000;
  await login('generation-expires');
  wall += 1_800_000;
  stalePost(afterLogout.revision);
  const afterExpiry = read();
  assert.equal(afterExpiry.otherCount, 1);
  assert.equal(afterExpiry.latestOtherAt, initial.latestOtherAt);

  wall = start;
  const replacement = await login('generation-replacement', current.headers);
  const next = myLoginsRequest(auth, replacement);
  assert.equal(auth.member(current), null);
  assert.throws(() => auth.myLogins(me, afterExpiry.revision, noAudit), {
    status: 401, code: 'unauthenticated',
  });
  stalePost(afterExpiry.revision, next);
  assert.ok(auth.member(target));
  const confirmed = auth.myLogins(next, null, () => {});
  const completed = auth.myLogins(next, confirmed.revision, () => {});
  assert.equal(completed.revokedCount, 1);
  stalePost(confirmed.revision, next);
  stalePost(completed.revision, next);
});

test('console authority binding revokes sessions and enforces profile changes, expiry and errors', async (t) => {
  const setup = await fixture(t);
  const { auth, configuredMember } = setup;
  const existing = signedIn(await mfaLogin(setup, 'before-authority-bind'));
  assert.equal(auth.member(existing), configuredMember);
  let profile = {
    version: 1, role: 'admin', until: null,
    sites: ['b', 'a'], devices: ['d1'], grants: ['g1'], pendingRevocation: false,
  };
  let calls = 0;
  const resolver = (member) => {
    assert.equal(member, configuredMember);
    calls++;
    if (profile instanceof Error) throw profile;
    return profile;
  };
  assert.throws(() => auth.bindConsoleAuthority('not-a-function'));
  auth.bindConsoleAuthority(resolver);
  assert.equal(calls, 0);
  assert.equal(auth.member(existing), null, 'first binding revokes existing sessions');
  assert.throws(() => auth.bindConsoleAuthority(resolver), /already bound/);

  const session = signedIn(await mfaLogin(setup, 'after-authority-bind'));
  assert.equal(auth.member(session), configuredMember);
  assert.ok(calls >= 2, 'login and session validation consult the resolver');
  const before = calls;
  profile = { ...profile, sites: ['a', 'b'] };
  assert.equal(auth.member(session), configuredMember, 'sorted profile values are stable');
  assert.ok(calls > before);
  profile = { ...profile, version: 2 };
  assert.equal(auth.member(session), null, 'profile change revokes');
  const next = signedIn(await mfaLogin(setup, 'after-authority-version'));
  profile = { ...profile, grants: ['g1', 'g2'] };
  assert.equal(auth.member(next), null, 'grant change revokes');
  const exceptionSession = signedIn(await mfaLogin(setup, 'after-authority-grant'));
  profile = new Error('authority unavailable');
  assert.equal(auth.member(exceptionSession), null, 'resolver errors revoke without fallback');
  profile = {
    version: 2, role: 'admin', until: null,
    sites: ['a', 'b'], devices: ['d1'], grants: ['g1', 'g2'], pendingRevocation: false,
  };
  assert.equal(auth.member(exceptionSession), null, 'revoked cookie cannot resume');
  profile = new Error('authority unavailable');
  rejectedFlow(await mfaLogin(setup, 'unavailable-login'));
  profile = {
    version: 2, role: 'disabled', until: null,
    sites: ['a', 'b'], devices: ['d1'], grants: ['g1', 'g2'], pendingRevocation: false,
  };
  rejectedFlow(await mfaLogin(setup, 'disabled-login'));

  const start = Date.now();
  let wall = start;
  let monotonic = 100;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  profile = {
    version: 2, role: 'admin', until: wall,
    sites: ['a', 'b'], devices: ['d1'], grants: ['g1', 'g2'], pendingRevocation: false,
  };
  rejectedFlow(await mfaLogin(setup, 'expired-authority-login'));
  profile = { ...profile, until: wall + 1000 };
  const expiring = signedIn(await mfaLogin(setup, 'expiring-authority'));
  const bounded = auth.sessionRemainingMs(expiring);
  assert.ok(bounded > 0 && bounded <= 1000, 'finite authority bounds remaining session time');
  assert.equal(auth.member(expiring), configuredMember);
  wall += 100;
  monotonic += 40;
  assert.equal(auth.sessionRemainingMs(expiring), 900);
  wall += 100;
  monotonic += 150;
  assert.equal(auth.sessionRemainingMs(expiring), 750, 'monotonic clock bounds finite duty');
  wall += 800;
  monotonic += 100;
  assert.equal(auth.member(expiring), null, 'authority expiry removes the session');
});

test('console step-up requires fresh admin login with valid MFA auth_time claims', async (t) => {
  const setup = await fixture(t, { withViewer: true });
  const { auth, grant } = setup;
  const wallStart = Math.floor(Date.now() / 1000) * 1000;
  let wall = wallStart;
  let monotonic = 100.25;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const startSec = wallStart / 1000;
  async function freshLogin(code, options) {
    const response = await request(auth, 'GET', '/auth/fresh');
    assert.equal(response.status, 302);
    const params = new URL(response.headers.location).searchParams;
    assert.equal(params.get('prompt'), 'login');
    assert.equal(params.get('max_age'), '0');
    const browser = checkCookie(response.headers['set-cookie'], '__Host-rete-flow', 300);
    const result = await request(auth, 'GET', grant({ browser, params }, code, options), { cookie: browser });
    return signedIn(result);
  }

  const ordinary = signedIn(await mfaLogin(setup, 'ordinary-fresh-claims', {
    claims: { amr: ['pwd', 'mfa'], auth_time: startSec },
  }));
  assert.deepEqual(auth.consoleStepUp(ordinary), { verified: false, expiresAt: null });
  const viewer = await freshLogin('fresh-viewer', {
    subject: 'u2', claims: { amr: ['pwd', 'mfa'], auth_time: startSec },
  });
  assert.deepEqual(auth.consoleStepUp(viewer), { verified: false, expiresAt: null });
  const missingMfa = await freshLogin('fresh-missing-mfa', { claims: { auth_time: startSec } });
  assert.deepEqual(auth.consoleStepUp(missingMfa), { verified: false, expiresAt: null });
  const missingTime = await freshLogin('fresh-missing-time', { claims: { amr: ['pwd', 'mfa'] } });
  assert.deepEqual(auth.consoleStepUp(missingTime), { verified: false, expiresAt: null });
  const stale = await freshLogin('fresh-stale-time', {
    claims: { amr: ['pwd', 'mfa'], auth_time: startSec - 1 },
  });
  assert.deepEqual(auth.consoleStepUp(stale), { verified: false, expiresAt: null });
  const future = await freshLogin('fresh-future-time', {
    claims: { amr: ['pwd', 'mfa'], auth_time: startSec + 1 },
  });
  assert.deepEqual(auth.consoleStepUp(future), { verified: false, expiresAt: null });
  const fractional = await freshLogin('fresh-fractional-time', {
    claims: { amr: ['pwd', 'mfa'], auth_time: startSec + 0.5 },
  });
  assert.deepEqual(auth.consoleStepUp(fractional), { verified: false, expiresAt: null });

  const verified = await freshLogin('fresh-verified', {
    claims: { amr: ['pwd', 'mfa'], auth_time: startSec },
  });
  const result = auth.consoleStepUp(verified);
  assert.deepEqual(Object.keys(result).sort(), ['expiresAt', 'verified']);
  assert.deepEqual(result, { verified: true, expiresAt: wallStart + 300_000 });
  wall += 60_000;
  monotonic += 60_000;
  assert.deepEqual(auth.consoleStepUp(verified), { verified: true, expiresAt: wallStart + 300_000 });
  wall = wallStart;
  assert.deepEqual(auth.consoleStepUp(verified), { verified: true, expiresAt: wallStart + 240_000 });
  monotonic += 240_000;
  assert.deepEqual(auth.consoleStepUp(verified), { verified: false, expiresAt: null });
});

test('fresh approval returnTo redirects only the exact literal without open redirects', async (t) => {
  const setup = await fixture(t);
  const { auth, grant, configuredMember } = setup;
  const wallStart = Math.floor(Date.now() / 1000) * 1000;
  const monotonic = 100.25;
  t.mock.method(Date, 'now', () => wallStart);
  t.mock.method(performance, 'now', () => monotonic);
  const claims = { amr: ['pwd', 'mfa'], auth_time: wallStart / 1000 };

  async function complete(path, code, expectedLocation) {
    const response = await request(auth, 'GET', path);
    assert.equal(response.status, 302);
    const params = new URL(response.headers.location).searchParams;
    assert.equal(params.get('response_type'), 'code');
    assert.equal(params.get('scope'), 'openid');
    assert.equal(params.get('code_challenge_method'), 'S256');
    assert.equal(params.get('redirect_uri'), origin + '/auth/callback');
    const browser = checkCookie(response.headers['set-cookie'], '__Host-rete-flow', 300);
    const result = await request(
      auth, 'GET', grant({ browser, params }, code, { claims }), { cookie: browser },
    );
    assert.equal(result.status, 302);
    assert.equal(result.headers.location, expectedLocation);
    assert.equal(result.headers['cache-control'], 'no-store');
    assert.equal(result.headers['referrer-policy'], 'no-referrer');
    const cookie = checkCookie(result.headers['set-cookie'][1], '__Host-rete-session', 1800);
    return incoming('GET', '/api/management/me', { cookie });
  }

  const approval = await complete(
    '/auth/fresh?returnTo=approval', 'fresh-return-approval', '/#/console/approval',
  );
  assert.equal(auth.member(approval), configuredMember);
  assert.deepEqual(auth.consoleStepUp(approval), {
    verified: true, expiresAt: wallStart + 300_000,
  });

  const ordinaryPaths = [
    '/auth/login',
    '/auth/login?returnTo=approval',
    '/auth/login?returnTo=Approval',
    '/auth/login?returnTo=%2F%23%2Fconsole%2Fapproval',
    '/auth/login?returnTo=https://evil.example/console/approval',
    '/auth/login?returnTo=//evil.example/console/approval',
    '/auth/login?returnTo=approval&returnTo=approval',
    '/auth/login?returnTo=approval&returnTo=https://evil.example/console/approval',
  ];
  const freshPaths = [
    '/auth/fresh',
    '/auth/fresh?returnTo=',
    '/auth/fresh?returnTo=Approval',
    '/auth/fresh?returnTo=%2F%23%2Fconsole%2Fapproval',
    '/auth/fresh?returnTo=https://evil.example/console/approval',
    '/auth/fresh?returnTo=//evil.example/console/approval',
    '/auth/fresh?returnTo=approval&returnTo=approval',
    '/auth/fresh?returnTo=approval&returnTo=https://evil.example/console/approval',
  ];
  let index = 0;
  for (const path of [...ordinaryPaths, ...freshPaths]) {
    const session = await complete(path, `return-${index++}`, '/');
    assert.equal(auth.member(session), configuredMember);
  }
});

test('my logins rejects invalid session revisions and preserves sessions on audit failure', async (t) => {
  const setup = await fixture(t);
  const { auth } = setup;
  const current = signedIn(await mfaLogin(setup, 'audit-current'));
  const target = signedIn(await mfaLogin(setup, 'audit-target'));
  const header = 'x-rete-session-revision';
  const noAudit = () => assert.fail('rejected operation must not audit');
  const revision = auth.sessionRevision(current);
  for (const headers of [{}, { [header]: '' }, { [header]: 'A'.repeat(32) }, { [header]: [revision, revision] }]) {
    const req = incoming('GET', '/api/management/my-logins', { ...current.headers, ...headers });
    assert.throws(() => auth.myLogins(req, null, noAudit), { status: 400, code: 'invalid-query' });
  }
  const wrong = incoming('GET', '/api/management/my-logins', {
    ...current.headers, [header]: revision === 'd'.repeat(32) ? 'e'.repeat(32) : 'd'.repeat(32),
  });
  assert.throws(() => auth.myLogins(wrong, null, noAudit), { status: 409, code: 'stale-logins' });

  const me = myLoginsRequest(auth, current);
  const confirmed = auth.myLogins(me, null, () => {});
  const failure = new Error('synthetic audit failure');
  for (const [expected, action] of [[null, 'read'], [confirmed.revision, 'revoke']]) {
    assert.throws(() => auth.myLogins(me, expected, (actualAction, count) => {
      assert.equal(actualAction, action);
      assert.equal(count, 1);
      throw failure;
    }), error => error === failure);
    assert.ok(auth.member(current));
    assert.ok(auth.member(target));
    assert.deepEqual(auth.myLogins(me, null, () => {}), confirmed);
  }
});

test('console session activity uses exact live revision hashes only', async (t) => {
  const setup = await fixture(t);
  const { auth, config, configuredMember } = setup;
  const hashFor = revision => createHash('sha256').update(revision, 'utf8').digest('hex');
  const session = signedIn(await mfaLogin(setup, 'console-active'));
  const revision = auth.sessionRevision(session);
  const hash = hashFor(revision);
  assert.equal(auth.isConsoleSessionActive(hash), true);
  assert.equal(auth.isConsoleSessionActive('A'.repeat(64)), false);
  assert.equal(auth.isConsoleSessionActive(hashFor('unknown-session')), false);
  for (const value of [undefined, null, '', revision, hash.slice(0, 32), hash.slice(0, 63),
    hash + '0']) {
    assert.equal(auth.isConsoleSessionActive(value), false);
  }

  const replacement = signedIn(await mfaLogin(setup, 'console-replacement', undefined, {
    headers: session.headers,
  }));
  const replacementHash = hashFor(auth.sessionRevision(replacement));
  assert.notEqual(replacementHash, hash);
  assert.equal(auth.isConsoleSessionActive(hash), false, 'replaced session hash is gone');
  assert.equal(auth.isConsoleSessionActive(replacementHash), true);

  config.members = [];
  assert.equal(auth.isConsoleSessionActive(replacementHash), false, 'removed identity is rejected');
  config.members = [configuredMember];
  assert.equal(auth.isConsoleSessionActive(replacementHash), false, 'removed session stays gone');
});

test('console session activity expires and signals removal without recursion', async (t) => {
  const setup = await fixture(t);
  const { auth } = setup;
  const start = Date.now();
  let wall = start;
  let monotonic = 100;
  let inside = false;
  let calls = 0;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const hashFor = revision => createHash('sha256').update(revision, 'utf8').digest('hex');

  const beforeBinding = signedIn(await mfaLogin(setup, 'console-before-binding'));
  const beforeHash = hashFor(auth.sessionRevision(beforeBinding));
  assert.equal(auth.isConsoleSessionActive(beforeHash), true);
  assert.throws(() => auth.bindConsoleSessionInvalidation('not-a-function'));
  assert.equal(auth.isConsoleSessionActive(beforeHash), true, 'no callback until bound');

  const first = signedIn(await mfaLogin(setup, 'console-signal-first'));
  const second = signedIn(await mfaLogin(setup, 'console-signal-second'));
  const firstHash = hashFor(auth.sessionRevision(first));
  const secondHash = hashFor(auth.sessionRevision(second));
  wall += 1_800_000;
  monotonic += 1_800_000;
  auth.bindConsoleSessionInvalidation(() => {
    assert.equal(inside, false, 'invalidation callback must not be re-entered');
    inside = true;
    calls += 1;
    if (calls === 1) {
      assert.equal(auth.isConsoleSessionActive(secondHash), false);
    }
    inside = false;
  });
  assert.throws(() => auth.bindConsoleSessionInvalidation(() => {}), /already bound/);
  assert.equal(auth.isConsoleSessionActive(firstHash), false);
  assert.equal(calls, 1, 'nested removal inside the callback does not re-enter it');
  assert.equal(auth.isConsoleSessionActive(secondHash), false);
  assert.equal(calls, 1);
  assert.equal(auth.isConsoleSessionActive(beforeHash), false);
  assert.equal(calls, 2);
  assert.equal(auth.member(beforeBinding), null);
});

test('console session invalidation binding returns an idempotent unsubscribe for that exact listener only', async (t) => {
  const setup = await fixture(t);
  const { auth } = setup;
  const calls = [];
  const listener = () => calls.push('listener');
  const firstRelease = auth.bindConsoleSessionInvalidation(listener);
  assert.equal(typeof firstRelease, 'function');
  assert.throws(() => auth.bindConsoleSessionInvalidation(() => calls.push('other')), /already bound/);
  await logoutSession(auth, signedIn(await mfaLogin(setup, 'first-listener')));
  assert.deepEqual(calls, ['listener']);
  firstRelease();
  firstRelease();
  await logoutSession(auth, signedIn(await mfaLogin(setup, 'released-listener')));
  assert.deepEqual(calls, ['listener'], 'released listener is not called');

  const secondRelease = auth.bindConsoleSessionInvalidation(listener);
  firstRelease();
  assert.throws(() => auth.bindConsoleSessionInvalidation(() => calls.push('other')), /already bound/,
    'stale unsubscribe must not release a later binding');
  await logoutSession(auth, signedIn(await mfaLogin(setup, 'rebound-listener')));
  assert.deepEqual(calls, ['listener', 'listener']);
  secondRelease();
  secondRelease();
  assert.throws(() => auth.bindConsoleSessionInvalidation('not-a-function'), /must be a function/);
  const thirdRelease = auth.bindConsoleSessionInvalidation(() => calls.push('third'));
  assert.throws(() => auth.bindConsoleSessionInvalidation(listener), /already bound/);
  thirdRelease();
  assert.equal(typeof auth.bindConsoleSessionInvalidation(listener), 'function');
});

test('pure console session peek matches admin liveness without mutating sessions or signaling invalidation', async (t) => {
  const setup = await fixture(t, { withViewer: true });
  const { auth } = setup;
  const start = Date.now();
  const startMonotonic = 100.25;
  let wall = start;
  let monotonic = startMonotonic;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const hashFor = revision => createHash('sha256').update(revision, 'utf8').digest('hex');

  const first = signedIn(await mfaLogin(setup, 'peek-first'));
  const firstHash = hashFor(auth.sessionRevision(first));
  assert.equal(auth.peekConsoleSessionActive(firstHash), true);
  for (const value of [undefined, null, '', 'A'.repeat(64), firstHash.slice(0, 63), firstHash + '0']) {
    assert.equal(auth.peekConsoleSessionActive(value), false);
  }

  const viewer = signedIn(await mfaLogin(setup, 'peek-viewer', { subject: 'u2' }));
  const viewerHash = hashFor(auth.sessionRevision(viewer));
  assert.equal(auth.isConsoleSessionActive(viewerHash), true);
  assert.equal(auth.peekConsoleSessionActive(viewerHash), false, 'non-admin sessions are not trusted');

  const second = signedIn(await mfaLogin(setup, 'peek-second'));
  const secondHash = hashFor(auth.sessionRevision(second));
  let invalidations = 0;
  auth.bindConsoleSessionInvalidation(() => { invalidations += 1; });

  wall = start + 1_800_000;
  monotonic = startMonotonic + 1_800_000;
  assert.equal(auth.peekConsoleSessionActive(firstHash), false);
  assert.equal(auth.peekConsoleSessionActive(secondHash), false);
  assert.equal(invalidations, 0, 'peek does not signal invalidation');

  wall = start + 1_799_999;
  monotonic = startMonotonic + 1_799_999;
  assert.equal(auth.peekConsoleSessionActive(firstHash), true, 'peek did not delete the session');
  assert.equal(auth.peekConsoleSessionActive(secondHash), true, 'peek did not touch siblings');

  monotonic = startMonotonic + 1_800_000;
  assert.equal(auth.peekConsoleSessionActive(firstHash), false, 'monotonic expiry is enforced');
  assert.equal(invalidations, 0);

  wall = start + 1_800_000;
  assert.equal(auth.isConsoleSessionActive(firstHash), false);
  assert.equal(invalidations, 1, 'authoritative expiry still signals removal');
  assert.equal(auth.isConsoleSessionActive(secondHash), false);
  assert.equal(invalidations, 2);
});

test('pure console session peek checks authority, membership, finite duty and MFA without revoking', async (t) => {
  const setup = await fixture(t);
  const { auth, configuredMember } = setup;
  const wallStart = Date.now();
  const monotonicStart = 100.25;
  let wall = wallStart;
  let monotonic = monotonicStart;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const hashFor = revision => createHash('sha256').update(revision, 'utf8').digest('hex');
  let profile = {
    version: 1, role: 'admin', until: null,
    sites: ['a'], devices: ['d1'], grants: ['g1'], pendingRevocation: false,
  };
  auth.bindConsoleAuthority(() => profile);
  const session = signedIn(await mfaLogin(setup, 'peek-authority'));
  const hash = hashFor(auth.sessionRevision(session));
  assert.equal(auth.peekConsoleSessionActive(hash), true);

  const unchanged = { ...profile };
  profile = { ...profile, version: 2 };
  assert.equal(auth.peekConsoleSessionActive(hash), false);
  profile = unchanged;
  assert.equal(auth.peekConsoleSessionActive(hash), true, 'peek did not revoke on profile mismatch');
  profile = { ...profile, role: 'viewer' };
  assert.equal(auth.peekConsoleSessionActive(hash), false, 'non-admin console role is rejected');
  profile = { ...profile, role: 'disabled' };
  assert.equal(auth.peekConsoleSessionActive(hash), false);
  profile = unchanged;
  assert.equal(auth.peekConsoleSessionActive(hash), true, 'peek did not revoke a disabled profile');
  profile = new Error('authority unavailable');
  assert.equal(auth.peekConsoleSessionActive(hash), false);
  profile = unchanged;
  assert.equal(auth.peekConsoleSessionActive(hash), true, 'peek did not revoke on resolver error');

  const originalId = configuredMember.id;
  configuredMember.id = 'reassigned';
  assert.equal(auth.peekConsoleSessionActive(hash), false, 'member identity must match');
  configuredMember.id = originalId;
  assert.equal(auth.peekConsoleSessionActive(hash), true, 'peek did not revoke a mismatched session');

  profile = { ...unchanged, until: wall + 1000 };
  const expiring = signedIn(await mfaLogin(setup, 'peek-expiring'));
  const expiringHash = hashFor(auth.sessionRevision(expiring));
  assert.equal(auth.peekConsoleSessionActive(expiringHash), true);
  wall += 400;
  monotonic += 100;
  assert.equal(auth.peekConsoleSessionActive(expiringHash), true);
  wall += 600;
  assert.equal(auth.peekConsoleSessionActive(expiringHash), false, 'wall duty expiry is enforced');
  wall -= 600;
  monotonic = monotonicStart + 1001;
  assert.equal(auth.peekConsoleSessionActive(expiringHash), false, 'monotonic duty expiry is enforced');
  wall = wallStart;
  monotonic = monotonicStart;
  assert.equal(auth.peekConsoleSessionActive(expiringHash), true, 'peek did not expire finite duty');
  wall = wallStart + 1001;
  assert.equal(auth.isConsoleSessionActive(expiringHash), false, 'authoritative expiry still revokes');
});

test('pure console session peek requires admin MFA evidence without removing non-MFA sessions', async (t) => {
  const harness = await fixture(t, { policy: { requireAdminMfa: true } });
  const { auth, configuredMember } = harness;
  const hashFor = revision => createHash('sha256').update(revision, 'utf8').digest('hex');
  configuredMember.role = 'viewer';
  const session = signedIn(await mfaLogin(harness, 'peek-mfa-missing'));
  const hash = hashFor(auth.sessionRevision(session));
  assert.equal(auth.peekConsoleSessionActive(hash), false, 'viewer session is not admin');
  configuredMember.role = 'admin';
  assert.equal(auth.peekConsoleSessionActive(hash), false, 'admin without MFA is rejected');
  configuredMember.role = 'viewer';
  assert.equal(auth.isConsoleSessionActive(hash), true, 'peek did not remove the session');
  configuredMember.role = 'admin';
  assert.equal(auth.peekConsoleSessionActive(hash), false);
  assert.equal(auth.isConsoleSessionActive(hash), false, 'authoritative expiry enforces MFA');
  const approved = signedIn(await mfaLogin(harness, 'peek-mfa-approved', {
    claims: { amr: ['pwd', 'mfa'] },
  }));
  assert.equal(auth.peekConsoleSessionActive(hashFor(auth.sessionRevision(approved))), true);
});

test('shell badge peek of an expired request preserves sessions and handoffs until authoritative expiry', async (t) => {
  const setup = await fixture(t);
  const { auth, configuredMember } = setup;
  const start = Date.now();
  const monotonicStart = 100.25;
  let wall = start;
  let monotonic = monotonicStart;
  t.mock.method(Date, 'now', () => wall);
  t.mock.method(performance, 'now', () => monotonic);
  const hashFor = revision => createHash('sha256').update(revision, 'utf8').digest('hex');

  async function adminLogin(code) {
    const response = await mfaLogin(setup, code);
    assert.equal(response.status, 302);
    const cookie = checkCookie(response.headers['set-cookie'][1], '__Host-rete-session', 1800);
    const revision = auth.sessionRevision(incoming('GET', '/api/management/me', { cookie }));
    assert.match(revision, /^[a-f0-9]{32}$/);
    return { cookie, revision, hash: hashFor(revision) };
  }

  const expired = await adminLogin('lifetime-expired');
  wall += 600_000;
  monotonic += 600_000;
  const current = await adminLogin('lifetime-current');
  const directory = await mkdtemp(join(tmpdir(), 'rete-console-lifetime-'));
  const dbPath = join(directory, 'management.sqlite');
  const scopeRevision = 'a'.repeat(64);
  const sessionContext = {
    organization: { id: 'org-1', label: 'Org' },
    principal: { id: configuredMember.id, label: configuredMember.id, role: 'admin' },
    permissions: { clients: true, organization: true },
    scopeRevision,
    scope: { sites: [], groups: [], os: [] },
    syncedAt: 0,
  };
  const registry = { me: () => sessionContext };
  const gatewayConfig = { db: dbPath, origin, organization: { id: 'org-1', label: 'Org' } };
  const observedBadges = [];
  const gateway = openConsoleGateway({
    auth,
    registry,
    config: gatewayConfig,
    dispatch: (ctx, action) => {
      if (action === 'shell.read') {
        observedBadges.push(ctx.isConsoleSessionActive(expired.hash));
        return { actions: [] };
      }
      return {};
    },
  });
  t.after(async () => {
    gateway.close();
    await rm(directory, { recursive: true, force: true });
  });
  gateway.withDatabase(db => {
    connections({
      db,
      registry,
      config: gatewayConfig,
      member: configuredMember,
      session: sessionContext,
      sessionRevision: current.revision,
      actorKey: actorKey(configuredMember),
      now: wall,
      admin: true,
      requireAdmin() {},
      audit() {},
    }, 'connection.list', {});
    db.prepare(`
      INSERT INTO console_connection_request
        (organization_id, request_id, device_id, binding, generation, mode, client,
         operator_key, session_revision_hash, state, consent_state, approval_state,
         issued_at, expires_at, updated_at)
      VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
    `).run(
      'org-1', 'conn_expired', 'device-1', 'binding-1', 1, 'desktop', 'app',
      'operator-key', expired.hash, 'pending', 'none', 'pending', 0, 9_999_999_999_999, 0,
    );
    return {};
  });

  wall = start + 1_800_001;
  monotonic = monotonicStart + 1_800_001;
  const req = Readable.from([Buffer.from(JSON.stringify({ action: 'shell.read', payload: {} }))]);
  req.method = 'POST';
  req.url = '/api/management/console';
  req.headers = {
    origin,
    'content-type': 'application/json',
    cookie: current.cookie,
    'x-rete-session-revision': current.revision,
    'x-rete-scope-revision': scopeRevision,
  };
  req.headersDistinct = Object.fromEntries(
    Object.entries(req.headers).map(([name, value]) => [name, [value]]),
  );
  req.socket = { encrypted: true };
  const res = {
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
  await gateway.route(req, res);
  assert.equal(res.status, 200);
  assert.deepEqual(res.body, { scopeRevision, data: { actions: [] } });
  assert.deepEqual(observedBadges, [false]);
  await Promise.resolve();
  await new Promise(resolve => setImmediate(resolve));

  const inspect = () => gateway.withDatabase(db => ({
    handoff: {
      ...db.prepare(
        'SELECT state, reason FROM console_connection_request WHERE request_id = ?',
      ).get('conn_expired'),
    },
    audits: db.prepare(
      'SELECT actor, event, target, summary FROM console_audit ORDER BY id',
    ).all().map(row => ({ ...row })),
  }));
  assert.deepEqual(inspect(), {
    handoff: { state: 'pending', reason: null },
    audits: [],
  }, 'badge peek causes no durable revocation or audit changes');

  wall = start + 1_700_000;
  monotonic = monotonicStart + 1_700_000;
  assert.equal(auth.peekConsoleSessionActive(expired.hash), true, 'badge peek kept the session alive');

  wall = start + 1_800_001;
  monotonic = monotonicStart + 1_800_001;
  assert.equal(auth.isConsoleSessionActive(expired.hash), false);
  await new Promise(resolve => setImmediate(resolve));
  const afterExpiry = inspect();
  assert.deepEqual(afterExpiry.handoff, { state: 'revoked', reason: 'session-invalid' });
  assert.deepEqual(afterExpiry.audits, [{
    actor: createHash('sha256').update('console-system:session-reconcile:v1').digest('hex'),
    event: 'connection.revoked',
    target: 'device-1',
    summary: 'request conn_expired revoked (session-invalid)',
  }]);
});
