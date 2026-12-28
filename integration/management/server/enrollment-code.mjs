import { DatabaseSync } from 'node:sqlite';
import { validId } from './config.mjs';
import { enrollmentCodeBody, json, rejectRequest, RequestError } from './http.mjs';
import { hasServiceBearer } from './service-readers.mjs';

const ISSUE_PREFIX = '/api/management/enrollment-codes/';
const STATUS_PREFIX = '/api/management/enrollment-code-status/';
const SUMMARY_PATH = '/api/management/enrollment-code-summary';
const CHECK_PATH = '/api/development/v1/enrollment-code-check';
const INVALID = 'invalid-enrollment-code';
const WINDOW_MS = 60_000;
const ATTEMPT_LIMIT = 5;
const SUMMARY_LIMIT = 20;

function hasBodyFraming(req) {
  const { 'content-length': length, 'transfer-encoding': encoding } = req.headersDistinct;
  return encoding || (length && (length.length !== 1 || length[0] !== '0'));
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
      take(isCurrent) {
        db.exec('BEGIN IMMEDIATE');
        try {
          // Hold the writer lock across the registry's separate read and the quota update.
          if (!isCurrent()) throw new RequestError(404, 'not-found');
          const state = read.get();
          // Preserve quota across clock rollback until wall time catches up.
          const observedAt = Math.max(now(), state?.observed_at ?? 0);
          const attempts = state ? JSON.parse(state.attempts).filter(at => observedAt - at < WINDOW_MS) : [];
          const allowed = attempts.length < ATTEMPT_LIMIT;
          if (allowed) attempts.push(observedAt);
          save.run(observedAt, JSON.stringify(attempts));
          db.exec('COMMIT');
          return allowed;
        } catch (error) {
          db.exec('ROLLBACK');
          throw error;
        }
      },
      close: () => db.close(),
    };
  } catch (error) {
    db.close();
    throw error;
  }
}

export function enrollmentCodeRoutes(registry, origin, limiter, authorize) {
  const isCurrent = () => registry.enrollmentCodesCurrent();

  async function issue(req, res) {
    if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
    const id = req.url.slice(ISSUE_PREFIX.length).split('?', 1)[0];
    if (!validId(id)) return rejectRequest(res, 404, 'not-found');
    authorize(req);
    if (req.url !== ISSUE_PREFIX + id) return rejectRequest(res, 400, INVALID);
    const origins = req.headersDistinct.origin;
    if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
    const body = await enrollmentCodeBody(req);
    const member = authorize(req);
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
    if (!limiter.take(isCurrent)) return rejectRequest(res, 429, 'rate-limited');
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
