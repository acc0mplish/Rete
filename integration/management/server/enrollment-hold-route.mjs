import { BODY_LIMIT, hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';
import { hasBody } from './relay-notices-route.mjs';
import { hasServiceBearer } from './service-readers.mjs';

export const ENROLLMENT_HOLD_PATH = '/api/management/enrollment-hold';
const ENROLLMENT_HOLD_HISTORY_PATH = `${ENROLLMENT_HOLD_PATH}/history`;

export function enrollmentHoldRouteFor(path) {
  if (path === ENROLLMENT_HOLD_PATH) return enrollmentHoldRoute;
  if (path === ENROLLMENT_HOLD_HISTORY_PATH) return enrollmentHoldHistoryRoute;
}

function enrollmentHoldHistoryRoute(registry, authorize, req, res) {
  if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
  if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
  const member = authorize();
  if (req.url !== ENROLLMENT_HOLD_HISTORY_PATH || hasBody(req)) {
    return rejectRequest(res, 400, 'invalid-query');
  }
  const { scopeRevision, sequence, events } = registry.enrollmentHoldHistory(member);
  if (scopeRevision !== req.headersDistinct['x-rete-scope-revision'][0]) {
    return rejectRequest(res, 403, 'forbidden');
  }
  return json(res, 200, {
    scopeRevision,
    sequence,
    events: events.map(({ sequence, action, changedAt, approved, proofs, codes }) =>
      ({ sequence, action, changedAt, approved, proofs, codes })),
  });
}

async function readCommand(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(400, 'invalid-query');
  }
  let body;
  try {
    body = await readJson(req, BODY_LIMIT, 'invalid-query', 2);
  } catch (error) {
    if (error instanceof RequestError && (error.status === 408 || error.status === 413)) {
      throw new RequestError(400, 'invalid-query');
    }
    throw error;
  }
  if (!body || !Object.hasOwn(body, 'action') || !Object.hasOwn(body, 'revision') ||
      (body.action !== 'pause' && body.action !== 'resume') ||
      typeof body.revision !== 'string' || !/^[0-9a-f]{64}$/.test(body.revision)) {
    throw new RequestError(400, 'invalid-query');
  }
  return body;
}

function sendSnapshot(res, { scopeRevision, revision, paused, sequence, approved, proofs, codes, changedAt }) {
  return json(res, 200, { scopeRevision, revision, paused, sequence, approved, proofs, codes, changedAt });
}

function validSessionRevision(value) {
  return typeof value === 'string' && value.length === 32 && /^[0-9a-f]+$/.test(value);
}

export function requireCurrentSession(auth, req) {
  const current = typeof auth?.sessionRevision === 'function' ? auth.sessionRevision(req) : null;
  if (!validSessionRevision(current)) throw new RequestError(401, 'unauthenticated');
  const revisions = req.headersDistinct['x-rete-session-revision'];
  if (revisions?.length !== 1 || !validSessionRevision(revisions[0])) {
    throw new RequestError(400, 'invalid-query');
  }
  if (revisions[0] !== current) throw new RequestError(409, 'stale-session');
}

export async function enrollmentHoldRoute(registry, authorize, req, res, origin, auth) {
  const write = req.method === 'POST';
  if (!write && req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
  if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
  let member = authorize();
  if (req.url !== ENROLLMENT_HOLD_PATH || (!write && hasBody(req))) {
    return rejectRequest(res, 400, 'invalid-query');
  }
  if (!write) return sendSnapshot(res, registry.enrollmentHold(member));

  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
  requireCurrentSession(auth, req);
  let body;
  try {
    body = await readCommand(req);
  } finally {
    member = authorize();
    requireCurrentSession(auth, req);
  }
  return sendSnapshot(res, registry.changeEnrollmentHold(member, body));
}
