import { validPool } from '../registry/relay-incident-state.mjs';
import { isNoticeRevision } from '../registry/relay-notice-ledger.mjs';
import { validId } from './config.mjs';
import { BODY_LIMIT, hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';
import { hasBody } from './relay-notices-route.mjs';
import { hasServiceBearer } from './service-readers.mjs';

async function readAssignment(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const body = await readJson(req, BODY_LIMIT, 'invalid-query', 4);
  if (!body || Object.keys(body).length !== 4 ||
      !['pool', 'revision', 'assignmentRevision', 'ownerId'].every(key => Object.hasOwn(body, key)) ||
      !validPool(body.pool) || !isNoticeRevision(body.revision) ||
      !isNoticeRevision(body.assignmentRevision) || (body.ownerId !== null && !validId(body.ownerId))) {
    throw new RequestError(400, 'invalid-query');
  }
  return body;
}

export async function relayOwnersRoute(registry, authorize, req, res, path, params, origin) {
  if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
  const write = req.method === 'POST';
  if (!write && req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
  let member = authorize();
  if (!write) {
    if (hasBody(req) || params.size !== 2 || !params.has('pool') || !params.has('revision')) {
      return rejectRequest(res, 400, 'invalid-query');
    }
    return json(res, 200, registry.relayOwners(member, params));
  }
  if (req.url !== path || params.size !== 0) return rejectRequest(res, 400, 'invalid-query');
  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
  let body;
  try {
    body = await readAssignment(req);
  } catch (error) {
    if (error instanceof RequestError && (error.status === 408 || error.status === 413)) {
      throw new RequestError(400, 'invalid-query');
    }
    throw error;
  } finally {
    member = authorize();
  }
  return json(res, 200, registry.assignRelayOwner(member, body));
}
