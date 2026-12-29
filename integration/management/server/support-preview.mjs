import { exactFields } from '../registry/software-snapshot.mjs';
import { isDeviceId } from '../registry/validation.mjs';
import { requireCurrentSession } from './enrollment-hold-route.mjs';
import { hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';

const list = '/api/management/support-list';
const stop = '/api/management/support-stop';

export function supportPreviewRouteFor(path) {
  if (path === list || path === stop) return supportPreviewRoute;
}

function authorize(auth, registry, req) {
  const member = !req.headersDistinct.authorization && req.headers.cookie && auth.member(req);
  if (!member) throw new RequestError(401, 'unauthenticated');
  requireCurrentSession(auth, req);
  const access = registry.supportPreview(member);
  const scopes = req.headersDistinct['x-rete-scope-revision'];
  if (!access || scopes?.length !== 1 || scopes[0] !== access.revision) {
    throw new RequestError(403, 'forbidden');
  }
  return access;
}

async function supportPreviewRoute(auth, registry, origin, req, res, path) {
  if (!registry.supportPreview || req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
  const initial = authorize(auth, registry, req);
  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) throw new RequestError(403, 'forbidden');
  if (req.url !== path || req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(400, 'invalid-query');
  }

  let body, access;
  try {
    body = await readJson(req, 1024, 'invalid-query', path === stop ? 2 : undefined);
  } finally {
    access = authorize(auth, registry, req);
    if (access.preview !== initial.preview || access.id !== initial.id ||
        access.revision !== initial.revision) throw new RequestError(409, 'stale-session');
  }
  const valid = path === list ? exactFields(body, []) : exactFields(body, ['id', 'revision']) &&
    isDeviceId(body.id) && typeof body.revision === 'string' &&
    /^[0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12}$/.test(body.revision);
  if (!valid) throw new RequestError(400, 'invalid-query');
  const items = path === list ? access.preview.list(access) : access.preview.stop(access, body);
  return json(res, 200, { scopeRevision: access.revision, items });
}
