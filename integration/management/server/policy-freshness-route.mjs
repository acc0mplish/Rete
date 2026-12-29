import { isDeepStrictEqual } from 'node:util';
import { createPolicyFreshnessReader } from '../registry/policy-freshness.mjs';
import { fail, json } from './http.mjs';

const detailHeaders = [
  'policy-observation', 'policy-history', 'desktop-history', 'report-certificate',
  'preflight-history', 'field-return', 'first-receipt',
];

function binding(device) {
  return structuredClone([device.id, device.enrollment?.generation ?? null, device.site, device.group,
    device.lastReportAt, device.recentReports?.[0], device.reportState, device.reportSuspended,
    device.reportControl?.suspended, device.collectionOutage, device.policyEvidence]);
}

function readStable(registry, sources, member, id, scopeRevision) {
  const observations = [];
  const capture = reader => key => {
    const query = structuredClone(key);
    const value = structuredClone(reader(key));
    observations.push({ reader, query, value });
    return value;
  };
  const read = createPolicyFreshnessReader({
    registry, clock: sources.clock, readIssued: capture(sources.readIssued),
    readVerifiedReport: sources.readVerifiedReport && capture(sources.readVerifiedReport),
  });
  const result = read(member, id, scopeRevision);
  for (const { reader, query, value } of observations) {
    if (!isDeepStrictEqual(value, structuredClone(reader(query)))) return null;
  }
  return result;
}

export function createPolicyFreshnessDetailRoute(auth, registry, sources) {
  return (req, res, member, session, id) => {
    const values = detailHeaders.map(name => req.headersDistinct['x-rete-' + name]);
    const flags = values.map(value => value !== undefined);
    if (values.some(value => value !== undefined && (value.length !== 1 || value[0] !== '1')) ||
        (flags[1] && !flags[0])) return fail(res, 400, 'invalid-query');
    if (flags.slice(3).some(Boolean) && !session.permissions.organization) return fail(res, 403, 'forbidden');

    const includePolicy = flags[0];
    flags.length = flags.lastIndexOf(true) + 1;
    const detail = registry.detail(member, id, ...flags);
    if (typeof sources?.readIssued !== 'function' || !includePolicy || !detail.device.policyEvidence || session.principal.role !== 'admin' ||
        session.permissions.organization !== true || detail.scopeRevision !== session.scopeRevision) {
      return json(res, 200, detail);
    }
    const revision = auth.sessionRevision?.(req);
    if (typeof revision !== 'string' || revision.length !== 32 || !/^[a-f0-9]{32}$/.test(revision)) {
      return json(res, 200, detail);
    }
    const expected = binding(detail.device);
    const { scopeRevision, principal: { id: actor }, organization: { id: organization } } = session;
    let current;
    try {
      current = readStable(registry, sources, member, id, scopeRevision);
    } catch {
      current = null;
    }
    const login = auth.member(req);
    if (!login) return fail(res, 401, 'unauthenticated');
    const access = registry.me(login);
    if (access.principal.role !== 'admin' || access.permissions.organization !== true ||
        access.principal.id !== actor || access.organization.id !== organization ||
        access.scopeRevision !== scopeRevision || auth.sessionRevision(req) !== revision) {
      return fail(res, 403, 'forbidden');
    }
    const latest = registry.detail(login, id, ...flags);
    if (latest.scopeRevision !== scopeRevision) return fail(res, 403, 'forbidden');
    res.setHeader('X-Rete-Session-Revision', revision);
    if (!current || !isDeepStrictEqual(expected, binding(current.device)) ||
        !isDeepStrictEqual(expected, binding(latest.device))) return json(res, 200, latest);
    const [, , site, group, , report] = expected;
    return json(res, 200, {
      ...latest,
      policyFreshness: { ...current.policyFreshness, siteId: site.id, groupId: group?.id ?? null,
        reportSequence: report?.sequence ?? null },
    });
  };
}
