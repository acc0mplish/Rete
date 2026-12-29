import { exactFields, isSoftwareFixtureId, isSoftwareVersion } from '../registry/software-snapshot.mjs';
import { requireCurrentSession } from './enrollment-hold-route.mjs';
import { supportPreviewRouteFor } from './support-preview.mjs';
import { auditQueryRouteFor } from './audit-queries.mjs';
import { hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';

export { createSoftwareReader } from './software-reader.mjs';

const routes = new Map([
  ['/api/management/software-list', 'list'],
  ['/api/management/software-detail', 'detail'],
  ['/api/management/software-posture', 'posture'],
]);

const invalid = () => new RequestError(400, 'invalid-query');
const validLogin = value => typeof value === 'string' && /^[0-9a-f]{32}$/.test(value);
const adminScope = (member, session) => session.principal?.id === member.id &&
  session.principal.role === 'admin' && session.permissions?.organization === true &&
  typeof session.organization?.id === 'string' && session.organization.id.length > 0 &&
  typeof session.scopeRevision === 'string' && session.scopeRevision.length > 0;
const allowedScope = (reader, member, session) => adminScope(member, session) &&
  session.permissions.clients === true && reader.allowsOrganization?.(session.organization.id) === true;
const cookieOnly = req => !req.headersDistinct.authorization && Boolean(req.headers.cookie);

export function softwarePreviewSession(reader, req, member, session, login) {
  return reader && cookieOnly(req) && validLogin(login) && allowedScope(reader, member, session)
    ? { ...session, softwarePreviewSupported: true } : session;
}

function authorize(reader, auth, registry, req) {
  const member = cookieOnly(req) && auth.member(req);
  if (!member) throw new RequestError(401, 'unauthenticated');
  requireCurrentSession(auth, req);
  const [login] = req.headersDistinct['x-rete-session-revision'];

  const session = registry.me(member);
  const revisions = req.headersDistinct['x-rete-scope-revision'];
  if (!allowedScope(reader, member, session) || revisions?.length !== 1 || revisions[0] !== session.scopeRevision) {
    throw new RequestError(403, 'forbidden');
  }
  return [login, member.id, member.issuer, member.subject, session.organization.id, session.scopeRevision];
}

function validBody(operation, body) {
  if (operation === 'list') {
    return exactFields(body, []) || (exactFields(body, ['productId', 'version']) &&
      isSoftwareFixtureId(body.productId) && isSoftwareVersion(body.version));
  }
  const fields = operation === 'detail' ? ['deviceId'] : ['deviceId', 'productId'];
  return exactFields(body, fields) && fields.every(field => isSoftwareFixtureId(body[field]));
}

export function browserQueryRouteFor(path) {
  return routes.has(path) ? softwarePreviewRoute : supportPreviewRouteFor(path) ?? auditQueryRouteFor(path);
}

async function softwarePreviewRoute(auth, registry, origin, req, res, path, reader) {
  if (!reader || req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
  const initial = authorize(reader, auth, registry, req);
  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) throw new RequestError(403, 'forbidden');
  if (req.url !== path || req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) throw invalid();

  function requireSamePrincipal() {
    const current = authorize(reader, auth, registry, req);
    if (current.some((value, index) => value !== initial[index])) throw new RequestError(409, 'stale-session');
  }

  let body;
  try {
    // Reuse strict JSON parsing with duplicate-key detection.
    body = await readJson(req, 1024, 'invalid-audit');
  } catch (error) {
    if (error instanceof RequestError && error.code === 'invalid-audit') throw invalid();
    throw error;
  } finally {
    requireSamePrincipal();
  }
  const operation = routes.get(path);
  if (!validBody(operation, body)) throw invalid();
  const result = reader[operation](body);
  requireSamePrincipal();
  return json(res, 200, result);
}
