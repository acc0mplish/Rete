import { isOperationId } from '../registry/receipts.mjs';
import { hasJsonType, json, readJson, rejectRequest, RequestError } from './http.mjs';
import { authorizedMember } from './trust-rollout-route.mjs';

const previewPath = '/api/management/audit-preview';
const exportPath = '/api/management/audit-export';
const fieldsByPath = new Map([
  [previewPath, ['id', 'generation', 'from', 'until']],
  [exportPath, ['previewId']],
]);
const invalid = () => new RequestError(400, 'invalid-query');
const validRevision = value => typeof value === 'string' && value.length === 32 && /^[0-9a-f]+$/.test(value);

export function auditQueryRouteFor(path) {
  if (fieldsByPath.has(path)) return auditQueryRoute;
}

async function auditQueryRoute(auth, registry, origin, req, res, path) {
  if (!registry.auditQueries || req.method !== 'POST') return rejectRequest(res, 404, 'not-found');
  if (req.headersDistinct.authorization) return rejectRequest(res, 401, 'unauthenticated');

  function authorize() {
    const member = authorizedMember(auth, registry, req, true);
    const login = auth.sessionRevision?.(req);
    if (!validRevision(login)) throw new RequestError(401, 'unauthenticated');
    return { member, login };
  }

  const initial = authorize();
  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) return rejectRequest(res, 403, 'forbidden');
  if (req.url !== path || req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) throw invalid();

  const fields = fieldsByPath.get(path);
  let body;
  let principal;
  try {
    body = await readJson(req, 1024, 'invalid-query', fields.length);
  } finally {
    principal = authorize();
    const { member, login } = principal;
    if (login !== initial.login || member.id !== initial.member.id ||
        member.issuer !== initial.member.issuer || member.subject !== initial.member.subject) {
      throw new RequestError(409, 'stale-session');
    }
  }
  if (!body || typeof body !== 'object' || Array.isArray(body) ||
      Object.keys(body).length !== fields.length || !fields.every(field => Object.hasOwn(body, field))) throw invalid();

  const { member, login } = principal;
  if (path === previewPath) return json(res, 200, registry.auditQueries.preview(member, login, body));
  if (!isOperationId(body.previewId)) throw invalid();
  return json(res, 200, registry.auditQueries.export(member, login, body.previewId));
}
