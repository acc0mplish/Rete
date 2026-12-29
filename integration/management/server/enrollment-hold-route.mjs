import { BODY_LIMIT, hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';
import { hasBody } from './relay-notices-route.mjs';
import { hasServiceBearer } from './service-readers.mjs';

export const ENROLLMENT_HOLD_PATH = '/api/management/enrollment-hold';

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

export async function enrollmentHoldRoute(registry, authorize, req, res, origin) {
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
  let body;
  try {
    body = await readCommand(req);
  } finally {
    member = authorize();
  }
  return sendSnapshot(res, registry.changeEnrollmentHold(member, body));
}
