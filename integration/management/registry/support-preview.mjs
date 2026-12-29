import { randomUUID } from 'node:crypto';
import { createSyntheticSupport } from './support-session.mjs';
import { fail } from './validation.mjs';

export function createSyntheticSupportPreview(options) {
  const { organizationId, generation } = options;
  const store = createSyntheticSupport(options);
  const targets = new Map(options.sessions.map(({ id, operatorId }) => [id, { operatorId, revision: randomUUID() }]));
  const operator = ({ id, siteIds }) => ({ organizationId, generation, kind: 'operator', id, siteIds });
  function list(access) {
    return store.listSessions(operator(access)).map(row => {
      const { operatorId, revision } = targets.get(row.id);
      return { ...row, revision, canStop: row.state === 'active' && operatorId === access.id };
    });
  }
  const preview = Object.freeze({
    organizationId,
    list,
    stop(access, { id, revision }) {
      const row = list(access).find(item => item.id === id);
      if (!row) fail(404, 'not-found');
      if (row.revision !== revision) fail(409, 'stale-support');
      store.requestStop(operator(access), id);
      return list(access);
    },
  });
  return { preview, store };
}

export function createSupportPreviewAccess(resolve, organizationId, scope) {
  if (typeof resolve !== 'function') return undefined;
  return (member, access = scope(member)) => {
    if (!access.admin) return undefined;
    const preview = resolve(organizationId);
    if (preview?.organizationId !== organizationId) return undefined;
    return {
      preview, revision: access.revision, id: access.configured.id,
      siteIds: new Set(access.configured.sites.filter(site => access.allowed.has(site))),
    };
  };
}
