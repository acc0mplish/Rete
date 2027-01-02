import { createHash, createHmac, randomBytes } from 'node:crypto';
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
const STEP_UP_MS = 5 * 60 * 1000;
const CONSOLE_ROLES = new Set(['viewer', 'admin', 'employee', 'delegate', 'disabled']);
const SESSION_HASH_PATTERN = /^[0-9a-f]{64}$/;
function sessionRevisionHash(revision) {
  return createHash('sha256').update(revision, 'utf8').digest('hex');
}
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
function isApprovalReturnRequest(req) {
  return req.method === 'GET' && req.url === '/auth/fresh?returnTo=approval';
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
  const sessionHashes = new Map();
  const observedKeys = new WeakMap();
  const loginGenerations = new Map();
  const loginsKey = randomBytes(32);
  let consoleAuthority = null;
  let consoleSessionInvalidation = null;
  let signalingConsoleInvalidation = false;

  function bindConsoleAuthority(resolve) {
    if (typeof resolve !== 'function') {
      throw new TypeError('console authority resolver must be a function');
    }
    if (consoleAuthority !== null) {
      throw new Error('console authority already bound');
    }
    consoleAuthority = resolve;
    for (const key of [...sessions.keys()]) removeSession(key);
  }

  function bindConsoleSessionInvalidation(callback) {
    if (typeof callback !== 'function') {
      throw new TypeError('console session invalidation callback must be a function');
    }
    if (consoleSessionInvalidation !== null) {
      throw new Error('console session invalidation already bound');
    }
    consoleSessionInvalidation = callback;
    let released = false;
    return () => {
      if (released) return;
      released = true;
      if (consoleSessionInvalidation === callback) {
        consoleSessionInvalidation = null;
      }
    };
  }

  function signalConsoleSessionInvalidation() {
    if (consoleSessionInvalidation === null || signalingConsoleInvalidation) return;
    signalingConsoleInvalidation = true;
    try {
      consoleSessionInvalidation();
    } finally {
      signalingConsoleInvalidation = false;
    }
  }

  function isConsoleSessionActive(hash) {
    if (typeof hash !== 'string' || !SESSION_HASH_PATTERN.test(hash)) return false;
    const key = sessionHashes.get(hash);
    if (key === undefined) return false;
    const session = sessions.get(key);
    if (!session) {
      sessionHashes.delete(hash);
      return false;
    }
    return validSession(key, session, Date.now(), performance.now()) !== null;
  }

  function peekConsoleSessionActive(hash) {
    if (typeof hash !== 'string' || !SESSION_HASH_PATTERN.test(hash)) return false;
    const key = sessionHashes.get(hash);
    if (key === undefined) return false;
    const session = sessions.get(key);
    if (!session) return false;
    if (typeof session.revision !== 'string' ||
        sessionRevisionHash(session.revision) !== hash) return false;
    if (typeof session.subject !== 'string' || typeof session.memberId !== 'string') return false;
    const member = findMember(session.subject);
    if (!member || member.issuer !== issuerId || member.subject !== session.subject ||
        member.id !== session.memberId) {
      return false;
    }
    const now = Date.now();
    const nowMonotonic = performance.now();
    let role = member.role;
    let dutyRemainingMs = Infinity;
    if (consoleAuthority) {
      let authority;
      try {
        authority = resolveConsoleAuthority(member);
      } catch {
        return false;
      }
      const snapshot = session.authority;
      if (!snapshot || authority.role === 'disabled' ||
          authority.key !== snapshot.key || authority.until !== snapshot.until ||
          authority.pendingRevocation !== snapshot.pendingRevocation) {
        return false;
      }
      role = authority.role;
      if (authority.until !== null) {
        const authorityRemaining = Math.min(
          snapshot.remainingMs,
          authority.until - now,
          Math.ceil(snapshot.monotonicExpiry - nowMonotonic),
        );
        if (!(authorityRemaining > 0)) return false;
        dutyRemainingMs = authorityRemaining;
      }
    }
    if (role !== 'admin') return false;
    const remainingMs = Math.min(
      session.remainingMs,
      session.expires - now,
      Math.ceil(session.monotonicExpiry - nowMonotonic),
      dutyRemainingMs,
    );
    if (!(remainingMs > 0)) return false;
    if (adminMfaRequired && !session.mfaSatisfied) return false;
    return true;
  }

  function resolveConsoleAuthority(member) {
    const profile = consoleAuthority(member);
    if (profile === null || typeof profile !== 'object' || Array.isArray(profile)) {
      throw new Error('invalid console authority');
    }
    const { version, role, until, sites, devices, grants, pendingRevocation } = profile;
    if (!Number.isSafeInteger(version) || version < 0 || !CONSOLE_ROLES.has(role) ||
      (until !== null && !(typeof until === 'number' && Number.isFinite(until))) ||
      typeof pendingRevocation !== 'boolean') {
      throw new Error('invalid console authority');
    }
    for (const list of [sites, devices, grants]) {
      if (!Array.isArray(list) || !list.every(item => typeof item === 'string')) {
        throw new Error('invalid console authority');
      }
    }
    const key = createHmac('sha256', loginsKey).update(JSON.stringify([
      version, role, [...sites].sort(), [...devices].sort(), [...grants].sort(),
    ])).digest('hex');
    return { key, role, until, pendingRevocation };
  }
  function advanceLogins(subject) {
    loginGenerations.set(subject, (loginGenerations.get(subject) ?? 0n) + 1n);
  }
  function removeSession(key) {
    const session = sessions.get(key);
    if (!session) return;
    sessions.delete(key);
    const hash = sessionRevisionHash(session.revision);
    if (sessionHashes.get(hash) === key) sessionHashes.delete(hash);
    observedKeys.delete(session);
    advanceLogins(session.subject);
    signalConsoleSessionInvalidation();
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
    let dutyRemainingMs = Infinity;
    if (consoleAuthority) {
      let authority;
      try {
        authority = resolveConsoleAuthority(member);
      } catch {
        removeSession(key);
        return null;
      }
      const snapshot = session.authority;
      if (!snapshot || authority.role === 'disabled' ||
        authority.key !== snapshot.key || authority.until !== snapshot.until ||
        authority.pendingRevocation !== snapshot.pendingRevocation) {
        removeSession(key);
        return null;
      }
      if (authority.until !== null) {
        const authorityRemaining = Math.min(
          snapshot.remainingMs,
          authority.until - now,
          Math.ceil(snapshot.monotonicExpiry - nowMonotonic),
        );
        if (authorityRemaining <= 0) {
          removeSession(key);
          return null;
        }
        snapshot.remainingMs = authorityRemaining;
        snapshot.monotonicExpiry = Math.min(
          snapshot.monotonicExpiry, nowMonotonic + authorityRemaining,
        );
        dutyRemainingMs = authorityRemaining;
      }
    }
    const remainingMs = Math.min(
      session.remainingMs,
      session.expires - now,
      Math.ceil(session.monotonicExpiry - nowMonotonic),
      dutyRemainingMs,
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

  function consoleStepUp(req) {
    const now = Date.now();
    const nowMonotonic = performance.now();
    const current = currentSession(req, now, nowMonotonic);
    if (!current || current.member.role !== 'admin') {
      return { verified: false, expiresAt: null };
    }
    const stepUp = sessions.get(current.key)?.stepUp;
    if (!stepUp) return { verified: false, expiresAt: null };
    const remainingMs = Math.min(
      stepUp.remainingMs,
      stepUp.expires - now,
      Math.ceil(stepUp.monotonicExpiry - nowMonotonic),
      current.remainingMs,
    );
    if (remainingMs <= 0) {
      stepUp.remainingMs = 0;
      return { verified: false, expiresAt: null };
    }
    stepUp.remainingMs = remainingMs;
    stepUp.monotonicExpiry = Math.min(stepUp.monotonicExpiry, nowMonotonic + remainingMs);
    return { verified: true, expiresAt: now + remainingMs };
  }

  async function login(req, res, fresh = false, approvalReturn = false) {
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
    const flowNow = Date.now();
    const deadline = createLoginDeadline(flowNow, performance.now(), FLOW_SECONDS * 1000);
    remember(flows, browserKey, {
      state, nonce, verifier, revision, ...deadline, claimed: false,
      fresh: fresh === true, freshStartedAt: fresh === true ? Math.floor(flowNow / 1000) : null,
      approvalReturn: fresh === true && approvalReturn === true,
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
      return await login(req, res, true, isApprovalReturnRequest(req));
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
      let adminRole;
      const isAdmin = () => (adminRole ??= member.role === 'admin');
      if (adminMfaRequired && isAdmin() && !mfaSatisfied) return deny(res);
      const sessionKey = randomBytes(32).toString('base64url');
      const revision = randomBytes(16).toString('hex');
      const now = Date.now();
      const nowMonotonic = performance.now();
      const authTime = claims.auth_time;
      const authTimeValid = Number.isSafeInteger(authTime) && authTime > 0 &&
        authTime <= Math.floor(now / 1000);
      const authTimeMs = authTimeValid ? authTime * 1000 : undefined;
      if (!active(now, nowMonotonic) || !matchesSession(now, nowMonotonic)) return deny(res);
      let authoritySnapshot = null;
      if (consoleAuthority) {
        let authority;
        try {
          authority = resolveConsoleAuthority(member);
        } catch {
          return deny(res);
        }
        if (authority.role === 'disabled' ||
          (authority.until !== null && authority.until <= now)) {
          return deny(res);
        }
        authoritySnapshot = {
          key: authority.key,
          until: authority.until,
          pendingRevocation: authority.pendingRevocation,
          remainingMs: authority.until === null ? null : authority.until - now,
          monotonicExpiry: authority.until === null ? null
            : nowMonotonic + (authority.until - now),
        };
      }
      let stepUp = null;
      if (flow.fresh === true && isAdmin() && hasMfa(claims.amr) && authTimeValid &&
        authTime >= flow.freshStartedAt) {
        const expires = authTimeMs + STEP_UP_MS;
        const remainingMs = expires - now;
        if (remainingMs > 0 && remainingMs <= STEP_UP_MS) {
          stepUp = {
            expires,
            remainingMs,
            monotonicExpiry: nowMonotonic + remainingMs,
          };
        }
      }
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
        authority: authoritySnapshot,
        stepUp,
      }, 4096, removeSession);
      sessionHashes.set(sessionRevisionHash(revision), sessionKey);
      advanceLogins(subject);
      res.setHeader('Set-Cookie', [
        cookie(FLOW_COOKIE, '', 0),
        cookie(SESSION_COOKIE, sessionKey, SESSION_SECONDS),
      ]);
      redirect(res, flow.approvalReturn === true && stepUp !== null
        ? '/#/console/approval' : '/');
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
    const isFresh = req.method === 'GET' && url.pathname === '/auth/fresh';
    const isCallback = req.method === 'GET' && url.pathname === '/auth/callback';
    const isLogout = req.method === 'POST' && url.pathname === '/auth/logout';
    if (!isLogin && !isFresh && !isCallback && !isLogout) return false;

    res.setHeader('Cache-Control', 'no-store');
    res.setHeader('Referrer-Policy', 'no-referrer');
    try {
      if (!req.socket?.encrypted) deny(res);
      else if (isLogin) await login(req, res);
      else if (isFresh) await login(req, res, true, isApprovalReturnRequest(req));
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
    myLogins, observeLogin, bindConsoleAuthority, consoleStepUp,
    isConsoleSessionActive, peekConsoleSessionActive, bindConsoleSessionInvalidation,
  };
}
