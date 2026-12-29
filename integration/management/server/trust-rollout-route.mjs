import { json, rejectRequest, RequestError } from './http.mjs';
import { hasBody } from './relay-notices-route.mjs';
import { hasServiceBearer } from './service-readers.mjs';

export const TRUST_ROLLOUT_PATH = '/api/management/trust-rollout';

export function authorizedMember(auth, registry, req, admin = false) {
  const member = auth.member(req);
  if (!member) throw new RequestError(401, 'unauthenticated');
  const session = registry.me(member);
  const revision = req.headersDistinct['x-rete-scope-revision'];
  if (revision?.length !== 1 || revision[0] !== session.scopeRevision ||
      (admin && !session.permissions.organization)) {
    throw new RequestError(403, 'forbidden');
  }
  return member;
}

export function trustRolloutRoute(registry, authorize, req, res, params) {
  if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
  if (hasServiceBearer(req)) return rejectRequest(res, 401, 'unauthenticated');
  const member = authorize();
  if (hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
  return json(res, 200, registry.trustRollout(member, params));
}
