import { json, rejectRequest } from './http.mjs';
import { hasBody, relayNoticesRoute } from './relay-notices-route.mjs';
import { relayOwnersRoute } from './relay-owners-route.mjs';
export { hasBody };

const relayRoutes = new Map([
  ['/api/management/relay-alerts', relayAlertsRoute],
  ['/api/management/relay-incidents', relayAlertsRoute],
  ['/api/management/relay-notices', relayNoticesRoute],
  ['/api/management/relay-owners', relayOwnersRoute],
]);

export function relayRouteFor(path) {
  return relayRoutes.get(path);
}

export function relayAlertsRoute(registry, authorize, req, res, path, params) {
  if (req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
  const member = authorize();
  if (req.url !== path || hasBody(req)) return rejectRequest(res, 400, 'invalid-query');
  const result = path.endsWith('/relay-incidents')
    ? registry.relayIncidents(member, params)
    : registry.relayAlerts(member, params);
  return json(res, 200, result);
}
