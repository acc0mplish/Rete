// Console organization directory backed by the RETE_CONSOLE_ORGANIZATIONS env var.

import { RequestError } from '../server/http.mjs';

const ENV_KEY = 'RETE_CONSOLE_ORGANIZATIONS';
const MAX_ORGANIZATIONS = 32;
const MAX_ID_LENGTH = 64;
const MAX_LABEL_LENGTH = 128;
const MAX_MEMBER_ID_LENGTH = 128;
const ORGANIZATION_KEYS = ['id', 'label', 'origin', 'members'];
const ORIGIN_PATTERN = /^https:\/\/console\.localhost:[0-9]{1,5}$/;

function invalidConfig() {
  return new RequestError(500, 'invalid-config');
}

function validIdentifier(value, maxLength) {
  return typeof value === 'string' && value.length > 0 && value.length <= maxLength &&
    value === value.trim() && !/[\u0000-\u001f\u007f\s]/.test(value);
}

function validLabel(value) {
  return typeof value === 'string' && value.length <= MAX_LABEL_LENGTH &&
    value.trim().length > 0 && !/[\u0000-\u001f\u007f]/.test(value);
}

function validOrigin(value) {
  if (typeof value !== 'string' || !ORIGIN_PATTERN.test(value)) return false;
  let url;
  try {
    url = new URL(value);
  } catch {
    return false;
  }
  return url.origin === value && url.protocol === 'https:' && url.hostname === 'console.localhost' &&
    url.username === '' && url.password === '' && url.pathname === '/' &&
    url.search === '' && url.hash === '' && url.port !== '' &&
    Number(url.port) >= 1 && Number(url.port) <= 65535;
}

function canonicalOrigin(value) {
  if (typeof value !== 'string' || value.length === 0) return null;
  try {
    return new URL(value).origin;
  } catch {
    return value;
  }
}

function loadOrganizations(ctx) {
  const raw = process.env[ENV_KEY];
  if (raw === undefined || raw.trim() === '') return [];
  let parsed;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw invalidConfig();
  }
  if (!Array.isArray(parsed) || parsed.length > MAX_ORGANIZATIONS) throw invalidConfig();
  const currentOrigin = canonicalOrigin(ctx?.config?.origin);
  const seenIds = new Set();
  const seenOrigins = new Set();
  const organizations = [];
  for (const entry of parsed) {
    if (!entry || typeof entry !== 'object' || Array.isArray(entry)) throw invalidConfig();
    const keys = Object.keys(entry);
    if (keys.length !== ORGANIZATION_KEYS.length ||
        !ORGANIZATION_KEYS.every(key => Object.hasOwn(entry, key))) {
      throw invalidConfig();
    }
    const { id, label, origin, members } = entry;
    if (!validIdentifier(id, MAX_ID_LENGTH) || !validLabel(label) || !validOrigin(origin) ||
        !Array.isArray(members) || members.length === 0) {
      throw invalidConfig();
    }
    if (seenIds.has(id) || seenOrigins.has(origin)) throw invalidConfig();
    if (currentOrigin !== null && origin === currentOrigin) throw invalidConfig();
    for (const memberId of members) {
      if (!validIdentifier(memberId, MAX_MEMBER_ID_LENGTH)) throw invalidConfig();
    }
    seenIds.add(id);
    seenOrigins.add(origin);
    organizations.push({ id, label, origin, members: [...members] });
  }
  return organizations;
}

function readIdentityString(...values) {
  for (const value of values) {
    if (typeof value === 'string' && value.length > 0) return value;
  }
  return null;
}

function requireMember(ctx) {
  if (!ctx || typeof ctx !== 'object' || !ctx.member || typeof ctx.member !== 'object') {
    throw new RequestError(401, 'unauthenticated');
  }
}

function memberMatches(ctx, allowedMembers) {
  const current = ctx.member;
  const sessionMember = ctx.session?.member && typeof ctx.session.member === 'object'
    ? ctx.session.member : null;
  const currentId = readIdentityString(current.id, sessionMember?.id);
  if (currentId === null || !allowedMembers.includes(currentId)) return null;
  const configuredMembers = Array.isArray(ctx.config?.members) ? ctx.config.members : [];
  const configured = configuredMembers.find(member =>
    member && typeof member === 'object' && member.id === currentId);
  if (!configured) return null;
  const configuredIssuer = readIdentityString(configured.issuer, configured.iss, configured.oidcIssuer,
    configured.oidc?.issuer, ctx.config?.oidc?.issuer, ctx.config?.issuer);
  const configuredSubject = readIdentityString(configured.subject, configured.sub, configured.oidcSubject,
    configured.oidc?.subject);
  const currentIssuer = readIdentityString(current.issuer, current.iss, current.oidcIssuer,
    current.oidc?.issuer, sessionMember?.issuer, sessionMember?.iss,
    ctx.session?.issuer, ctx.session?.iss) ?? configuredIssuer;
  const currentSubject = readIdentityString(current.subject, current.sub, current.oidcSubject,
    current.oidc?.subject, sessionMember?.subject, sessionMember?.sub,
    ctx.session?.subject, ctx.session?.sub);
  if (configuredIssuer !== null && currentIssuer !== configuredIssuer) return null;
  if (configuredSubject !== null && currentSubject !== configuredSubject) return null;
  return { id: currentId };
}

function allowedOrganizations(ctx) {
  const organizations = loadOrganizations(ctx);
  return organizations.filter(organization => memberMatches(ctx, organization.members) !== null);
}

function emptyPayload(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload) ||
      Object.keys(payload).length !== 0) {
    throw new RequestError(400, 'invalid-payload');
  }
}

function selectedId(payload) {
  if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
    throw new RequestError(400, 'invalid-payload');
  }
  const keys = Object.keys(payload);
  if (keys.length !== 1 || !Object.hasOwn(payload, 'id') ||
      !validIdentifier(payload.id, MAX_ID_LENGTH)) {
    throw new RequestError(400, 'invalid-payload');
  }
  return payload.id;
}

function list(ctx, payload) {
  requireMember(ctx);
  emptyPayload(payload);
  return {
    items: allowedOrganizations(ctx).map(({ id, label, origin }) => ({ id, label, origin })),
  };
}

function select(ctx, payload) {
  requireMember(ctx);
  const id = selectedId(payload);
  const organization = loadOrganizations(ctx).find(entry => entry.id === id);
  if (!organization || memberMatches(ctx, organization.members) === null) {
    throw new RequestError(404, 'not-found');
  }
  if (typeof ctx.audit === 'function') {
    ctx.audit('directory.select', organization.id, 'Selected console organization');
  }
  return { id: organization.id, label: organization.label, origin: organization.origin };
}

export function directory(ctx, action, payload) {
  switch (action) {
    case 'directory.list': return list(ctx, payload);
    case 'directory.select': return select(ctx, payload);
    default: throw new RequestError(404, 'not-found');
  }
}
