import { BODY_LIMIT, hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';
import { hasServiceBearer } from './service-readers.mjs';

export function hasBody(req) {
  return req.headers['transfer-encoding'] !== undefined || Number(req.headers['content-length']) > 0;
}

async function readAcknowledgement(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
  const body = await readJson(req, BODY_LIMIT, 'invalid-query', 2);
  if (!body || !Object.hasOwn(body, 'pool') || !Object.hasOwn(body, 'revision') ||
      !Number.isSafeInteger(body.pool) || body.pool < 1 || body.pool > 65535 ||
      typeof body.revision !== 'string' || !/^[0-9a-f]{64}$/.test(body.revision)) {
    throw new RequestError(400, 'invalid-query');
  }
  return body;
}

export async function relayNoticesRoute(registry, authorize, req, res, path, params, origin) {
  if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
  const write = req.method === 'POST';
  if (!write && req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
  let member = authorize();
  if (!write) {
    if (hasBody(req) || (params.size === 0 && req.url !== path)) {
      return rejectRequest(res, 400, 'invalid-query');
    }
    return json(res, 200, registry.relayNotices(member, params));
  }
  if (req.url !== path || params.size !== 0) return rejectRequest(res, 400, 'invalid-query');
  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
  let body;
  try {
    body = await readAcknowledgement(req);
  } catch (error) {
    if (error instanceof RequestError && (error.status === 408 || error.status === 413)) {
      throw new RequestError(400, 'invalid-query');
    }
    throw error;
  } finally {
    member = authorize();
  }
  return json(res, 200, registry.ackRelayNotice(member, body));
}
