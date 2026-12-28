import { createHash, timingSafeEqual } from 'node:crypto';
import { policyChangeLabel } from '../policy-change-label.mjs';
import { fail, json, rejectRequest } from './http.mjs';

export const SERVICE_INVENTORY_PATH = '/api/service/v1/inventory';
export const SERVICE_WATCHES_PATH = '/api/service/v1/report-watches';
export const SERVICE_POLICY_PATH = '/api/service/v1/policy-evidence';
const inventoryPermission = 'inventory:read';
const watchPermission = 'report-watches:read';
const policyPermission = 'policy-evidence:read';
const permissions = new Set([inventoryPermission, watchPermission, policyPermission]);
const hex = /^[0-9a-f]{64}$/;
const bearer = /^Bearer ([0-9a-f]{64})$/;
const fields = ['id', 'organizationId', 'siteId', 'groupId', 'permission', 'tokenSha256', 'expiresAt'];

function validExpiry(value) {
  if (typeof value !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(value)) {
    return false;
  }
  const date = new Date(value);
  return Number.isFinite(date.getTime()) && date.toISOString() === value;
}

export function validateServiceReaders(readers, organizationId, siteIds, validId) {
  if (readers === undefined) return;
  const invalid = () => new Error('Invalid configuration: serviceReaders');
  if (!Array.isArray(readers) || readers.length > 32) throw invalid();

  const ids = new Set();
  const hashes = new Set();
  for (const reader of readers) {
    if (!reader || typeof reader !== 'object' || Array.isArray(reader)) throw invalid();
    const hasFeatureFilter = Object.hasOwn(reader, 'featureFilter');
    const hasPolicyChangeFilter = Object.hasOwn(reader, 'policyChangeFilter');
    if (Reflect.ownKeys(reader).length !== fields.length + Number(hasFeatureFilter) + Number(hasPolicyChangeFilter) ||
        !fields.every(field => Object.prototype.propertyIsEnumerable.call(reader, field)) ||
        (hasFeatureFilter && (reader.permission !== inventoryPermission || reader.featureFilter !== true ||
          !Object.prototype.propertyIsEnumerable.call(reader, 'featureFilter'))) ||
        (hasPolicyChangeFilter && (reader.permission !== policyPermission || reader.policyChangeFilter !== true ||
          !Object.prototype.propertyIsEnumerable.call(reader, 'policyChangeFilter'))) ||
        !validId(reader.id) || ids.has(reader.id) || reader.organizationId !== organizationId ||
        !siteIds.has(reader.siteId) || typeof reader.groupId !== 'string' || !hex.test(reader.groupId) ||
        !permissions.has(reader.permission) ||
        typeof reader.tokenSha256 !== 'string' ||
        !hex.test(reader.tokenSha256) || hashes.has(reader.tokenSha256) || !validExpiry(reader.expiresAt)) {
      throw invalid();
    }
    ids.add(reader.id);
    hashes.add(reader.tokenSha256);
  }
}

export function hasServiceBearer(req) {
  return req.headersDistinct.authorization?.some(value => /^Bearer[ \t]+[0-9a-f]{64}$/i.test(value));
}

export function serviceInventoryRoute(registry, readers, now = Date.now) {
  return serviceReadRoute(readers, inventoryPermission, now,
    (principal, params) => registry.serviceInventory(principal, params),
    principal => registry.serviceDenied(principal));
}

export function serviceWatchesRoute(registry, readers, now = Date.now) {
  return serviceReadRoute(readers, watchPermission, now, async (principal, params) => {
    const { total, items, nextCursor } = await registry.serviceWatches(principal, params);
    return {
      total,
      items: items.map(({ id, generation, operationId, state, startedAt, expiresAt, finishedAt, sequence }) =>
        ({ id, generation, operationId, state, startedAt, expiresAt, finishedAt, sequence })),
      nextCursor,
    };
  }, principal => registry.serviceWatchDenied(principal));
}

function policyEvidence(observation) {
  if (observation === null) return null;
  const { version, local, effective, receivedAt, different } = observation;
  return { version, local, effective, receivedAt, different };
}

export function servicePolicyRoute(registry, readers, now = Date.now) {
  return serviceReadRoute(readers, policyPermission, now, async (principal, params) => {
    const change = params.get('change');
    const label = policyChangeLabel(params.get('module'), change);
    const { total, items, nextCursor } = await registry.servicePolicy(principal, params);
    if (change !== null && label === null) {
      throw new Error('Invalid policy change response');
    }
    return {
      total,
      items: items.map(item => {
        const { id, generation, terminal, clipboard } = item;
        const evidence = { id, generation, terminal: policyEvidence(terminal), clipboard: policyEvidence(clipboard) };
        if (label === null) return evidence;
        if (!Object.hasOwn(item, 'change') || item.change !== label) {
          throw new Error('Invalid policy change response');
        }
        return { ...evidence, change: label };
      }),
      nextCursor,
    };
  }, principal => registry.servicePolicyDenied(principal));
}

function serviceReadRoute(readers, permission, now, read, deny) {
  const entries = readers.filter(reader => reader.permission === permission).map(({ tokenSha256, ...principal }) => ({
    digest: Buffer.from(tokenSha256, 'hex'),
    principal: Object.freeze(principal),
    expires: Date.parse(principal.expiresAt),
  }));

  return async (req, res, params) => {
    if (!entries.length || req.method !== 'GET') return rejectRequest(res, 404, 'not-found');
    const headers = req.headersDistinct;
    const authorization = headers.authorization;
    const token = authorization?.length === 1 ? bearer.exec(authorization[0])?.[1] : undefined;
    let entry;
    if (token) {
      const digest = createHash('sha256').update(token, 'utf8').digest();
      for (const candidate of entries) {
        if (timingSafeEqual(candidate.digest, digest)) entry = candidate;
      }
    }

    const blocked = headers.cookie || headers.origin || headers['transfer-encoding'] ||
      (headers['content-length'] && (headers['content-length'].length !== 1 ||
        headers['content-length'][0] !== '0'));
    if (blocked || !entry || now() >= entry.expires) {
      try {
        await deny(entry?.principal ?? null);
      } catch {
        return rejectRequest(res, 503, 'unavailable');
      }
      return rejectRequest(res, 401, 'unauthenticated');
    }

    let page;
    try {
      page = await read(entry.principal, params);
    } catch (error) {
      if (error?.status === 400 && ['invalid-query', 'cursor-expired'].includes(error.code)) {
        return fail(res, 400, error.code);
      }
      if (error?.status === 401) return fail(res, 401, 'unauthenticated');
      if (error?.status === 403) return fail(res, 403, 'forbidden');
      return rejectRequest(res, 503, 'unavailable');
    }
    return json(res, 200, page);
  };
}
