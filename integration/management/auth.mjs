import { createHmac, randomBytes } from 'node:crypto';
import { readFile } from 'node:fs/promises';
import { performance } from 'node:perf_hooks';
import { getCACertificates, setDefaultCACertificates } from 'node:tls';
import * as oidc from 'openid-client';
import { createLoginDeadline } from './login-deadline.mjs';
import { FORBIDDEN } from './login-failure.mjs';
import { createLoginObserver } from './organization/job-session/login-observer.mjs';
import { requireAdminMfa } from './server/config.mjs';
import { RequestError } from './server/http.mjs';
const FLOW_COOKIE = '__Host-rete-flow';
const SESSION_COOKIE = '__Host-rete-session';
const SESSION_REVISION_HEADER = 'x-rete-session-revision';
const FLOW_SECONDS = 300;
const SESSION_SECONDS = 1800;
const SESSION_MS = SESSION_SECONDS * 1000;
function cookie(name, value, seconds) {
  return `${name}=${value}; Max-Age=${seconds}; Path=/; Secure; HttpOnly; SameSite=Lax`;
}
function readCookie(req, name) {
  let value = null;
  for (const part of (req.headers.cookie ?? '').split(';')) {
    const entry = part.trim();
    if (!entry.startsWith(`${name}=`)) continue;
    if (value !== null) return null;
    value = entry.slice(name.length + 1);
  }
  return value && /^[A-Za-z0-9_-]{43}$/.test(value) ? value : null;
}
function remember(entries, key, record, capacity, remove = id => entries.delete(id),
  isExpired = (value, now) => value.expires <= now) {
  const now = Date.now();
  for (const [id, value] of entries) {
    if (isExpired(value, now)) remove(id);
  }
  if (entries.size >= capacity) remove(entries.keys().next().value);
  entries.set(key, record);
}
function redirect(res, location) {
  res.writeHead(302, { Location: location }).end();
}
function deny(res) {
  res.writeHead(403, { 'Content-Type': 'text/html; charset=utf-8' }).end(FORBIDDEN);
}
function httpsUrl(value) {
  const url = new URL(value);
  if (url.protocol !== 'https:' || url.username || url.password) throw new Error();
  return url;
}
function hasMfa(amr) {
  return Array.isArray(amr) && amr.includes('mfa') &&
    amr.every(value => typeof value === 'string' && value.length > 0 &&
      !/[\s\p{White_Space}\p{Cc}\p{Cf}]/u.test(value));
}
export async function createAuth(config) {
  let origin;
  let provider;
  let issuerId;
  let adminMfaRequired;
  try {
    adminMfaRequired = requireAdminMfa(config.oidc);
    const settings = { ...config.oidc };
    issuerId = settings.issuer;
    origin = httpsUrl(config.origin).origin;
    const issuer = httpsUrl(issuerId);
    if (!settings.clientSecret) throw new Error();
    const ca = await readFile(settings.ca, 'utf8');
    setDefaultCACertificates([...getCACertificates('default'), ca]);
    provider = await oidc.discovery(
      issuer,
      settings.clientId,
      { token_endpoint_auth_method: 'client_secret_basic' },
      oidc.ClientSecretBasic(settings.clientSecret),
      { timeout: 5, execute: [oidc.enableNonRepudiationChecks] },
    );
    const metadata = provider.serverMetadata();
    if (metadata.issuer !== issuerId) throw new Error();
    for (const endpoint of [metadata.authorization_endpoint, metadata.token_endpoint, metadata.jwks_uri]) {
      httpsUrl(endpoint);
    }
  } catch {
    throw new Error('조직 로그인 설정을 초기화할 수 없습니다.');
  }

  const callbackUrl = new URL('/auth/callback', origin);
  const flows = new Map();
  const sessions = new Map();
  const observedKeys = new WeakMap();
  const loginGenerations = new Map();
  const loginsKey = randomBytes(32);
  function advanceLogins(subject) {
    loginGenerations.set(subject, (loginGenerations.get(subject) ?? 0n) + 1n);
  }
  function removeSession(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    observedKeys.delete(session);
    advanceLogins(session.subject);
  }
  function findMember(subject) {
    return config.members.find(entry => entry.issuer === issuerId && entry.subject === subject);
  }
  function removeMismatchedSessions(subject, member) {
    for (const [key, session] of sessions) {
      if (session.subject === subject && (!member || session.memberId !== member.id)) {
        removeSession(key);
      }
    }
  }
  function validSession(key, session, now, nowMonotonic) {
    const member = findMember(session.subject);
    if (!member || session.memberId !== member.id) {
      removeMismatchedSessions(session.subject, member);
      return null;
    }
    const remainingMs = Math.min(
      session.remainingMs,
      session.expires - now,
      Math.ceil(session.monotonicExpiry - nowMonotonic),
    );
    if (remainingMs <= 0) {
      removeSession(key);
      return null;
    }
    session.remainingMs = remainingMs;
    session.monotonicExpiry = Math.min(session.monotonicExpiry, nowMonotonic + remainingMs);
    if (adminMfaRequired && member.role === 'admin' && !session.mfaSatisfied) {
      removeSession(key);
      return null;
    }
    return { key, member, revision: session.revision, remainingMs, authTimeMs: session.authTimeMs };
  }

  function currentSession(req, now = Date.now(), nowMonotonic = performance.now()) {
    if (!req.socket?.encrypted) return null;
    const key = readCookie(req, SESSION_COOKIE);
    const session = sessions.get(key);
    return session ? validSession(key, session, now, nowMonotonic) : null;
  }
  function readObservedSession(session) {
    const key = observedKeys.get(session);
    return sessions.get(key) === session ? validSession(key, session, Date.now(), performance.now()) : null;
  }
  function observeLogin(req) {
    const current = currentSession(req);
    if (!current) return null;
    const session = sessions.get(current.key);
    observedKeys.set(session, current.key);
    return createLoginObserver(session, readObservedSession);
  }

  function myLogins(req, expectedRevision, audit) {
    const now = Date.now();
    const nowMonotonic = performance.now();
    const current = currentSession(req, now, nowMonotonic);
    if (!current) throw new RequestError(401, 'unauthenticated');
    const revisions = req.headersDistinct?.[SESSION_REVISION_HEADER] ??
      [req.headers[SESSION_REVISION_HEADER]];
    if (revisions.length !== 1 || !/^[0-9a-f]{32}$/.test(revisions[0])) {
      throw new RequestError(400, 'invalid-query');
    }
    const stale = () => { throw new RequestError(409, 'stale-logins'); };
    if (revisions[0] !== current.revision) stale();

    const { subject, startedAt } = sessions.get(current.key);
    const otherKeys = [];
    let latestOtherAt = null;
    for (const [key, session] of sessions) {
      if (key === current.key || session.subject !== subject ||
          !validSession(key, session, now, nowMonotonic)) continue;
      otherKeys.push(key);
      latestOtherAt = session.startedAt;
    }
    const revisionFor = keys => createHmac('sha256', loginsKey).update(JSON.stringify([
      issuerId, subject, current.key, current.revision, String(loginGenerations.get(subject)), keys,
    ])).digest('hex');
    const revision = revisionFor(otherKeys);
    const otherCount = otherKeys.length;
    if (expectedRevision === null) {
      audit('read', otherCount);
      return { revision, startedAt, otherCount, latestOtherAt, revokedCount: 0 };
    }
    if (expectedRevision !== revision || otherCount === 0) stale();
    audit('revoke', otherCount);
    for (const key of otherKeys) removeSession(key);
    return { revision: revisionFor([]), startedAt, otherCount: 0, latestOtherAt: null, revokedCount: otherCount };
  }

  function member(req) {
    return currentSession(req)?.member ?? null;
  }

  function sessionRevision(req) {
    return currentSession(req)?.revision ?? null;
  }

  function sessionRemainingMs(req) {
    return currentSession(req)?.remainingMs ?? null;
  }

  function sessionAuthTimeMs(req) {
    return currentSession(req)?.authTimeMs;
  }

  async function login(req, res, fresh = false) {
    const revision = currentSession(req)?.revision;
    const browserKey = randomBytes(32).toString('base64url');
    const state = oidc.randomState();
    const nonce = oidc.randomNonce();
    const verifier = oidc.randomPKCECodeVerifier();
    const destination = oidc.buildAuthorizationUrl(provider, {
      redirect_uri: callbackUrl.href,
      response_type: 'code',
      scope: 'openid',
      state,
      nonce,
      code_challenge: await oidc.calculatePKCECodeChallenge(verifier),
      code_challenge_method: 'S256',
      ...(fresh ? { prompt: 'login', max_age: 0 } : {}),
    });
    flows.delete(readCookie(req, FLOW_COOKIE));
    const deadline = createLoginDeadline(Date.now(), performance.now(), FLOW_SECONDS * 1000);
    remember(flows, browserKey, {
      state, nonce, verifier, revision, ...deadline, claimed: false,
    }, 1024, undefined, (flow, now) => !flow.active(now, performance.now()));
    res.setHeader('Set-Cookie', cookie(FLOW_COOKIE, browserKey, FLOW_SECONDS));
    redirect(res, destination.href);
    return true;
  }

  async function loginFresh(req, res) {
    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    if (!req?.socket?.encrypted) {
      deny(res);
      return false;
    }
    try {
      return await login(req, res, true);
    } catch {
      if (!res.headersSent) deny(res);
      return false;
    }
  }

  async function callback(req, res, url) {
    const key = readCookie(req, FLOW_COOKIE);
    const flow = flows.get(key);
    const active = (now = Date.now(), nowMonotonic = performance.now()) =>
      flows.get(key) === flow && flow.active(now, nowMonotonic);
    if (!flow) return deny(res);
    if (!active()) {
      flows.delete(key);
      return deny(res);
    }
    const states = url.searchParams.getAll('state');
    if (flow.claimed || states.length !== 1 || states[0] !== flow.state) {
      return deny(res);
    }

    // Claim before yielding. Keep the claim revocable during the token exchange.
    flow.claimed = true;
    const matchesSession = (now, nowMonotonic) => flow.revision === undefined ||
      flow.revision === currentSession(req, now, nowMonotonic)?.revision;
    try {
      if (!matchesSession()) return deny(res);
      const currentUrl = new URL(callbackUrl);
      currentUrl.search = url.search;
      if (!active()) return deny(res);
      const tokens = await oidc.authorizationCodeGrant(provider, currentUrl, {
        expectedState: flow.state,
        expectedNonce: flow.nonce,
        pkceCodeVerifier: flow.verifier,
        idTokenExpected: true,
      });
      if (!active() || !matchesSession()) return deny(res);
      const claims = tokens.claims();
      const subject = claims?.sub;
      if (claims?.iss !== issuerId || typeof subject !== 'string') {
        return deny(res);
      }
      const member = findMember(subject);
      const mfaSatisfied = adminMfaRequired && hasMfa(claims.amr);
      if (!active()) return deny(res);
      removeMismatchedSessions(subject, member);
      if (!member) return deny(res);
      if (adminMfaRequired && member.role === 'admin' && !mfaSatisfied) return deny(res);
      const sessionKey = randomBytes(32).toString('base64url');
      const revision = randomBytes(16).toString('hex');
      const now = Date.now();
      const nowMonotonic = performance.now();
      const authTime = claims.auth_time;
      const authTimeMs = Number.isSafeInteger(authTime) && authTime > 0 &&
        authTime <= Math.floor(now / 1000) ? authTime * 1000 : undefined;
      if (!active(now, nowMonotonic) || !matchesSession(now, nowMonotonic)) return deny(res);
      removeSession(readCookie(req, SESSION_COOKIE));
      remember(sessions, sessionKey, {
        subject,
        memberId: member.id,
        mfaSatisfied,
        authTimeMs,
        revision,
        startedAt: new Date(now).toISOString(),
        expires: now + SESSION_MS,
        monotonicExpiry: nowMonotonic + SESSION_MS,
        remainingMs: SESSION_MS,
      }, 4096, removeSession);
      advanceLogins(subject);
      res.setHeader('Set-Cookie', [
        cookie(FLOW_COOKIE, '', 0),
        cookie(SESSION_COOKIE, sessionKey, SESSION_SECONDS),
      ]);
      redirect(res, '/');
    } finally {
      if (flows.get(key) === flow) flows.delete(key);
    }
  }

  function logout(req, res) {
    const header = req.headers[SESSION_REVISION_HEADER];
    const revisions = req.headersDistinct?.[SESSION_REVISION_HEADER] ??
      (header === undefined ? undefined : [header]);
    if (revisions !== undefined) {
      const session = currentSession(req);
      if (!session || revisions.length !== 1 || revisions[0] !== session.revision) {
        return res.writeHead(409).end();
      }
      removeSession(session.key);
    } else {
      flows.delete(readCookie(req, FLOW_COOKIE));
      removeSession(readCookie(req, SESSION_COOKIE));
      res.setHeader('Set-Cookie', [cookie(FLOW_COOKIE, '', 0), cookie(SESSION_COOKIE, '', 0)]);
    }
    res.writeHead(204).end();
  }

  async function handle(req, res) {
    if (!req.url?.startsWith('/') || req.url.startsWith('//')) return false;
    const url = URL.parse(req.url, origin);
    if (url?.origin !== origin) return false;
    const isLogin = req.method === 'GET' && url.pathname === '/auth/login';
    const isCallback = req.method === 'GET' && url.pathname === '/auth/callback';
    const isLogout = req.method === 'POST' && url.pathname === '/auth/logout';
    if (!isLogin && !isCallback && !isLogout) return false;

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (!req.socket?.encrypted) deny(res);
      else if (isLogin) await login(req, res);
      else if (isCallback) await callback(req, res, url);
      else if (req.headers.origin !== origin) deny(res);
      else logout(req, res);
    } catch {
      if (!res.headersSent) deny(res);
    }
    return true;
  }

  return {
    handle, member, sessionRevision, sessionRemainingMs, sessionAuthTimeMs, loginFresh,
    myLogins, observeLogin,
  };
}
