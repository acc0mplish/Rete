import { DatabaseSync } from 'node:sqlite';
import { validId } from './config.mjs';
import { requireCurrentSession } from './enrollment-hold-route.mjs';
import { enrollmentCodeBody, json, rejectRequest, RequestError } from './http.mjs';
import { hasServiceBearer } from './service-readers.mjs';

const ISSUE_PREFIX = '/api/management/enrollment-codes/';
const STATUS_PREFIX = '/api/management/enrollment-code-status/';
const SUMMARY_PATH = '/api/management/enrollment-code-summary';
const CHECK_PATH = '/api/development/v1/enrollment-code-check';
const INVALID = 'invalid-enrollment-code';
const WINDOW_MS = 60_000;
const WINDOW_SECONDS = WINDOW_MS / 1000;
const ATTEMPT_LIMIT = 5;
const SUMMARY_LIMIT = 20;

function hasBodyFraming(req) {
  const { 'content-length': length, 'transfer-encoding': encoding } = req.headersDistinct;
  return encoding || (length && (length.length !== 1 || length[0] !== '0'));
}

function validTimestamp(value) {
  return Number.isSafeInteger(value) && value >= 0;
}

function readAttempts(state) {
  const { observed_at: observedAt, attempts: stored } = state;
  const attempts = JSON.parse(stored);
  if (!validTimestamp(observedAt) || !Array.isArray(attempts) ||
      attempts.length < 1 || attempts.length > ATTEMPT_LIMIT ||
      JSON.stringify(attempts) !== stored || attempts.some((at, index) =>
        !validTimestamp(at) || at > observedAt || observedAt - at >= WINDOW_MS ||
        (index > 0 && at < attempts[index - 1]))) {
    throw new RequestError(503, 'unavailable');
  }
  return attempts;
}

export function createEnrollmentCodeLimiter(path, now = Date.now) {
  const db = new DatabaseSync(path);
  try {
    db.exec(`
      PRAGMA busy_timeout = 5000;
      CREATE TABLE IF NOT EXISTS development_enrollment_rate_limit (
        singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
        observed_at INTEGER NOT NULL,
        attempts TEXT NOT NULL
      ) STRICT;
    `);
    const read = db.prepare('SELECT observed_at, attempts FROM development_enrollment_rate_limit WHERE singleton = 1');
    const save = db.prepare(`
      INSERT INTO development_enrollment_rate_limit VALUES (1, ?, ?)
      ON CONFLICT (singleton) DO UPDATE SET observed_at = excluded.observed_at, attempts = excluded.attempts
    `);
    return {
      take(isCurrent, onDenied) {
        let retryAfter;
        db.exec('BEGIN IMMEDIATE');
        try {
          // Hold the writer lock across the registry's separate read and the quota update.
          if (!isCurrent()) throw new RequestError(404, 'not-found');
          const state = read.get();
          const currentTime = now();
          if (!validTimestamp(currentTime)) throw new RequestError(503, 'unavailable');
          const previousAttempts = state ? readAttempts(state) : [];
          // Preserve quota across clock rollback until wall time catches up.
          const observedAt = Math.max(currentTime, state?.observed_at ?? 0);
          const attempts = previousAttempts.filter(at => observedAt - at < WINDOW_MS);
          const allowed = attempts.length < ATTEMPT_LIMIT;
          if (allowed) attempts.push(observedAt);
          const stored = JSON.stringify(attempts);
          if (save.run(observedAt, stored).changes !== 1) throw new RequestError(503, 'unavailable');
          const saved = read.get();
          if (saved?.observed_at !== observedAt || saved.attempts !== stored) {
            throw new RequestError(503, 'unavailable');
          }
          if (!allowed) {
            // Subtract timestamps first to avoid overflowing a safe integer near the clock limit.
            const ageMs = Math.max(0, currentTime - attempts[0]);
            const remainingMs = WINDOW_MS - ageMs;
            retryAfter = Math.max(1, Math.min(WINDOW_SECONDS, Math.ceil(remainingMs / 1000)));
          }
          db.exec('COMMIT');
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
        if (retryAfter === undefined) return true;
        onDenied?.(retryAfter);
        return false;
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function enrollmentCodeRoutes(registry, origin, limiter, authorize, auth) {
  const isCurrent = () => registry.enrollmentCodesCurrent();

  async function issue(req, res) {
    if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
    const id = req.url.slice(ISSUE_PREFIX.length).split('?', 1)[0];
    if (!validId(id)) return rejectRequest(res, 404, 'not-found');
    authorize(req);
    if (req.url !== ISSUE_PREFIX + id) return rejectRequest(res, 400, INVALID);
    const origins = req.headersDistinct.origin;
    if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
    requireCurrentSession(auth, req);
    let body;
    let member;
    try {
      body = await enrollmentCodeBody(req);
    } finally {
      member = authorize(req);
      requireCurrentSession(auth, req);
    }
    try {
      return json(res, 200, registry.issueEnrollmentCode(member, id, body));
    } catch (error) {
      if ([401, 403, 404].includes(error?.status) ||
          (error?.status === 400 && error.code === INVALID) ||
          (error?.status === 409 && error.code === 'stale-enrollment-code')) throw error;
      throw new RequestError(503, 'unavailable');
    }
  }

  async function check(req, res) {
    let allowed;
    let retryAfter = WINDOW_SECONDS;
    try {
      allowed = limiter.take(isCurrent, seconds => { retryAfter = seconds; });
    } catch (error) {
      if (error instanceof RequestError && error.status === 404) throw error;
      throw new RequestError(503, 'unavailable');
    }
    if (!allowed) {
      res.setHeader('Retry-After', String(retryAfter));
      return rejectRequest(res, 429, 'rate-limited');
    }
    if (req.url !== CHECK_PATH) return rejectRequest(res, 400, INVALID);
    const { cookie, origin: suppliedOrigin, authorization } = req.headersDistinct;
    if (cookie || suppliedOrigin || authorization) return rejectRequest(res, 403, 'forbidden');
    const body = await enrollmentCodeBody(req, true);
    try {
      return json(res, 200, registry.checkEnrollmentCode(body));
    } catch (error) {
      if (error?.status === 400) throw new RequestError(400, INVALID);
      if (error?.status === 403) throw new RequestError(403, 'forbidden');
      if (error?.status === 404) throw new RequestError(404, 'not-found');
      throw new RequestError(503, 'unavailable');
    }
  }

  function status(req, res, path) {
    const id = path.slice(STATUS_PREFIX.length);
    if (!validId(id) || req.url.split('?', 1)[0] !== path) return rejectRequest(res, 404, 'not-found');
    if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
    const member = authorize(req);
    if (req.url !== path || hasBodyFraming(req)) {
      return rejectRequest(res, 400, INVALID);
    }
    try {
      return json(res, 200, registry.enrollmentCodeStatus(member, id));
    } catch (error) {
      if ([401, 403, 404].includes(error?.status)) throw error;
      throw new RequestError(503, 'unavailable');
    }
  }

  function summary(req, res) {
    if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
    const member = authorize(req);
    if (hasBodyFraming(req)) return rejectRequest(res, 400, INVALID);
    const ids = new Set();
    for (const [key, id] of new URLSearchParams(req.url.slice(SUMMARY_PATH.length))) {
      if (key !== 'device' || !validId(id) || ids.has(id) || ids.size === SUMMARY_LIMIT) {
        return rejectRequest(res, 400, INVALID);
      }
      ids.add(id);
    }
    if (!ids.size) return rejectRequest(res, 400, INVALID);
    try {
      return json(res, 200, registry.enrollmentCodeSummary(member, [...ids]));
    } catch (error) {
      if (error?.status === 401) throw new RequestError(401, 'unauthenticated');
      if (error?.status === 403) throw new RequestError(403, 'forbidden');
      if (error?.status === 404) throw new RequestError(404, 'not-found');
      throw new RequestError(503, 'unavailable');
    }
  }

  return path => {
    const statusRead = path === STATUS_PREFIX.slice(0, -1) || path.startsWith(STATUS_PREFIX);
    const summaryRead = path === SUMMARY_PATH;
    const installation = path === CHECK_PATH;
    if (!statusRead && !summaryRead && !installation && !path.startsWith(ISSUE_PREFIX)) return null;
    return (req, res) => {
      const method = statusRead || summaryRead ? 'GET' : 'POST';
      if (!limiter || req.method !== method || !isCurrent()) return rejectRequest(res, 404, 'not-found');
      if (summaryRead) return summary(req, res);
      if (statusRead) return status(req, res, path);
      return installation ? check(req, res) : issue(req, res);
    };
  };
}
