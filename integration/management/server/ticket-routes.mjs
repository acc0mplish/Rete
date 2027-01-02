import { hasJsonType, json, readJson, RequestError } from './http.mjs';
import { readTicketQuality } from './ticket-quality.mjs';

const CAPABILITIES = '/api/support/capabilities';
const PUBLIC_TICKET = '/api/support/ticket';
const STAFF_TICKETS = '/api/management/support-tickets';
const BODY_LIMIT = 4096;
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_ENTRIES = 2048;
const STAFF_STATES = ['waiting', 'assigned', 'active', 'cancelled', 'closed', 'expired'];
const LIST_STATES = new Set(['all', ...STAFF_STATES]);
const LIST_FIELDS = new Set(['action', 'state', 'cursor', 'limit', 'invitationId']);
const DEFAULT_PAGE_SIZE = 50;
const MAX_PAGE_SIZE = 100;
const CURSOR_PATTERN = /^[A-Za-z0-9_-]{1,512}$/;
const INVITATION_ID_PATTERN =
  /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const CONTROL_CHARS = /[\u0000-\u001f\u007f]/;
const ERROR_CODES = new Map([
  [400, 'invalid-request'],
  [401, 'unauthenticated'],
  [403, 'forbidden'],
  [404, 'not-found'],
  [408, 'request-timeout'],
  [409, 'conflict'],
  [413, 'body-too-large'],
  [415, 'unsupported-media-type'],
  [429, 'rate-limited'],
]);
const CODE = /^[a-z][a-z0-9-]{0,63}$/;

function portalPath(path) {
  return path === '/support' || path.startsWith('/support/') ||
    path === '/customer' || path.startsWith('/customer/') ||
    path.startsWith('/support-assets/') || path === '/support-icon.svg' || path === '/icon.svg' ||
    path.startsWith('/downloads/');
}

function hasBody(req) {
  const length = req.headers['content-length'];
  return (length !== undefined && Number(length) !== 0) || req.headers['transfer-encoding'] !== undefined;
}

function requireOrigin(req, origin) {
  const origins = req.headersDistinct.origin;
  if (origins?.length !== 1 || origins[0] !== origin) throw new RequestError(403, 'forbidden');
}

function requireJson(req) {
  if (req.headersDistinct['content-type']?.length !== 1 || !hasJsonType(req)) {
    throw new RequestError(415, 'unsupported-media-type');
  }
}

async function readTicketBody(req, invalidCode) {
  requireJson(req);
  const body = await readJson(req, BODY_LIMIT, invalidCode);
  if (!body || typeof body !== 'object' || Array.isArray(body)) {
    throw new RequestError(400, invalidCode);
  }
  return body;
}

function sendError(res, error) {
  if (res.destroyed || res.writableEnded) return;
  if (res.headersSent) {
    res.destroy();
    return;
  }
  const status = Number.isInteger(error?.status) && error.status >= 400 && error.status <= 499
    ? error.status : 503;
  const code = typeof error?.code === 'string' && CODE.test(error.code)
    ? error.code : ERROR_CODES.get(status) ?? (status === 503 ? 'unavailable' : 'invalid-request');
  res.setHeader('Connection', 'close');
  json(res, status, { error: code });
}

async function respond(res, work) {
  try {
    const payload = await work();
    if (!res.destroyed && !res.writableEnded) json(res, 200, payload);
  } catch (error) {
    sendError(res, error);
  }
}

function isPlainObject(value) {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function validIdString(value, max = 256) {
  return typeof value === 'string' && value.length > 0 && value.length <= max && !CONTROL_CHARS.test(value);
}

function validLabel(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 256 && !CONTROL_CHARS.test(value);
}

function allowsSite(session, site) {
  const sites = session?.scope?.sites;
  if (Array.isArray(sites)) return sites.some(item => item?.id === site || item === site);
  if (typeof sites === 'string') return sites === site;
  return Boolean(sites && typeof sites.has === 'function' && sites.has(site));
}

function validAuthorityFields(authority, minVersion) {
  if (!isPlainObject(authority)) return false;
  if (typeof authority.role !== 'string' || authority.role.length === 0 || authority.role.length > 256) return false;
  if (!Number.isInteger(authority.version) || authority.version < minVersion) return false;
  if (!Array.isArray(authority.grants) || !authority.grants.every(item => typeof item === 'string')) return false;
  if (!Array.isArray(authority.sites) || !authority.sites.every(item => typeof item === 'string')) return false;
  if (authority.devices !== undefined &&
      (!Array.isArray(authority.devices) || !authority.devices.every(item => typeof item === 'string'))) {
    return false;
  }
  if (authority.until !== null && !(typeof authority.until === 'number' && Number.isFinite(authority.until))) return false;
  if (typeof authority.pendingRevocation !== 'boolean') return false;
  return true;
}

function validDutyShape(duty) {
  return validAuthorityFields(duty, 1);
}

function validSessionScope(scope) {
  if (!isPlainObject(scope)) return false;
  const sites = scope.sites;
  if (Array.isArray(sites)) {
    return sites.every(item => typeof item === 'string'
      ? validIdString(item)
      : isPlainObject(item) && validIdString(item.id));
  }
  if (typeof sites === 'string') return validIdString(sites);
  return Boolean(sites && typeof sites.has === 'function');
}

function validDelegateAuthority(authority, site, now) {
  if (!isPlainObject(authority) || authority.role !== 'delegate') return false;
  if (!validDutyShape(authority)) return false;
  if (authority.pendingRevocation !== false) return false;
  if (!authority.grants.includes('support')) return false;
  if (!authority.sites.includes(site)) return false;
  return authority.until === null || authority.until > now;
}

// Classifies a persisted registry.me() response into an explicit eligibility
// decision or a malformed/unavailable result that must not be mistaken for an
// authoritative revocation.
function classifyMemberSession(member, session, site, scopedMembers, now) {
  if (!isPlainObject(member) || !validIdString(member.id)) return { status: 'malformed' };
  if (!isPlainObject(session)) return { status: 'malformed' };
  const principal = session.principal;
  if (!isPlainObject(principal) || principal.id !== member.id || !validLabel(principal.label) ||
      typeof principal.role !== 'string' || principal.role.length === 0 || principal.role.length > 256) {
    return { status: 'malformed' };
  }
  const permissions = session.permissions;
  if (!isPlainObject(permissions) || typeof permissions.clients !== 'boolean' ||
      typeof permissions.organization !== 'boolean') {
    return { status: 'malformed' };
  }
  if (typeof session.scopeRevision !== 'string' || session.scopeRevision.length === 0) {
    return { status: 'malformed' };
  }
  if (!validSessionScope(session.scope)) return { status: 'malformed' };
  if (session.duty !== undefined && !validDutyShape(session.duty)) {
    return { status: 'malformed' };
  }
  if (permissions.organization === true) {
    return principal.role === 'admin' && allowsSite(session, site)
      ? { status: 'eligible', label: principal.label }
      : { status: 'ineligible' };
  }
  if (principal.role !== 'viewer') return { status: 'ineligible' };
  if (session.duty !== undefined) {
    if (session.duty.role === 'delegate') {
      // Delegates are authorized by their explicit support grant and duty
      // site; registry scope may legitimately be empty with clients=false.
      return validDelegateAuthority(session.duty, site, now)
        ? { status: 'eligible', label: principal.label }
        : { status: 'ineligible' };
    }
    // Explicit duty roles do not inherit legacy site-viewer access.
    return { status: 'ineligible' };
  }
  if (!allowsSite(session, site)) return { status: 'ineligible' };
  if (permissions.clients !== true || !scopedMembers.has(member.id)) return { status: 'ineligible' };
  return { status: 'eligible', label: principal.label };
}

function eligibleSession(member, session, site, scopedMembers, now) {
  const result = classifyMemberSession(member, session, site, scopedMembers, now);
  return result.status === 'eligible' ? result.label : null;
}

function isAuthzFailure(error) {
  return error?.status === 401 || error?.status === 403 ||
    error?.code === 'unauthenticated' || error?.code === 'forbidden' || error?.code === 'no-membership';
}

function normalizeSupportMembers(members, memberIds) {
  const scopedMembers = memberIds instanceof Set ? memberIds : new Set(memberIds ?? []);
  let configuredMembers = null;
  if (members !== undefined && members !== null) {
    if (!Array.isArray(members)) throw new TypeError('Invalid support route dependencies');
    configuredMembers = new Map();
    for (const entry of members) {
      if (!isPlainObject(entry) || !validIdString(entry.id)) {
        throw new TypeError('Invalid support route dependencies');
      }
      configuredMembers.set(entry.id, entry);
    }
  }
  return { scopedMembers, configuredMembers };
}

function resolveSupportStaff(registry, member, site, scopedMembers, now) {
  let session;
  try {
    session = registry.me(member);
  } catch (error) {
    if (isAuthzFailure(error)) return { status: 'ineligible' };
    return { status: 'unavailable', error };
  }
  return classifyMemberSession(member, session, site, scopedMembers, now);
}

function resolveSupportStaffLabel(registry, member, site, scopedMembers, now) {
  const result = resolveSupportStaff(registry, member, site, scopedMembers, now);
  return result.status === 'eligible' ? result.label : null;
}

export function createSupportStaffCheck({ registry, site, members, memberIds } = {}) {
  if (!registry || typeof registry.me !== 'function' || typeof site !== 'string' || site.length === 0) {
    throw new TypeError('Invalid support staff check dependencies');
  }
  const { scopedMembers, configuredMembers } = normalizeSupportMembers(members, memberIds);
  return function isStaffEligible(id) {
    if (!validIdString(id)) return false;
    const member = configuredMembers !== null ? configuredMembers.get(id) : { id };
    if (!member) return false;
    const result = resolveSupportStaff(registry, member, site, scopedMembers, Date.now());
    if (result.status === 'eligible') return true;
    if (result.status === 'ineligible') return false;
    // Registry read failures and malformed responses are UNKNOWN, never a
    // permanent denial: callers must not offboard owners or delete invitations.
    if (result.error !== undefined) throw result.error;
    return null;
  };
}

function timestampMs(value) {
  if (typeof value === 'number') {
    return Number.isSafeInteger(value) && value >= 0 ? value : null;
  }
  if (typeof value !== 'string' || value.length === 0 || value.length > 64 || CONTROL_CHARS.test(value)) return null;
  const time = Date.parse(value);
  return Number.isSafeInteger(time) && time >= 0 ? time : null;
}

function encodeCursor(row) {
  return Buffer.from(JSON.stringify({ v: 1, createdAt: row.createdAt, id: row.id }), 'utf8')
    .toString('base64url');
}

function decodeCursor(cursor) {
  if (typeof cursor !== 'string' || !CURSOR_PATTERN.test(cursor)) return null;
  let raw;
  try {
    raw = Buffer.from(cursor, 'base64url').toString('utf8');
  } catch {
    return null;
  }
  if (Buffer.from(raw, 'utf8').toString('base64url') !== cursor) return null;
  let payload;
  try {
    payload = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!isPlainObject(payload)) return null;
  const keys = Object.keys(payload);
  if (keys.length !== 3 || !keys.includes('v') || !keys.includes('createdAt') || !keys.includes('id')) return null;
  if (payload.v !== 1) return null;
  const time = timestampMs(payload.createdAt);
  if (time === null || !validIdString(payload.id)) return null;
  return { id: payload.id, createdAt: payload.createdAt, time };
}

function validateListPayload(body) {
  const keys = Object.keys(body);
  if (keys.some(key => !LIST_FIELDS.has(key))) throw new RequestError(400, 'invalid-ticket');
  if (body.action !== 'list') throw new RequestError(400, 'invalid-ticket');
  const state = Object.hasOwn(body, 'state') && body.state !== undefined ? body.state : 'all';
  if (typeof state !== 'string' || !LIST_STATES.has(state)) throw new RequestError(400, 'invalid-ticket');
  let limit = DEFAULT_PAGE_SIZE;
  if (Object.hasOwn(body, 'limit') && body.limit !== undefined) {
    if (!Number.isInteger(body.limit) || body.limit < 1) throw new RequestError(400, 'invalid-ticket');
    limit = Math.min(body.limit, MAX_PAGE_SIZE);
  }
  let cursor = null;
  if (Object.hasOwn(body, 'cursor') && body.cursor !== undefined) {
    cursor = decodeCursor(body.cursor);
    if (cursor === null) throw new RequestError(400, 'invalid-ticket');
  }
  let invitationId = null;
  if (Object.hasOwn(body, 'invitationId') && body.invitationId !== undefined) {
    if (typeof body.invitationId !== 'string' || !INVITATION_ID_PATTERN.test(body.invitationId)) {
      throw new RequestError(400, 'invalid-ticket');
    }
    invitationId = body.invitationId;
  }
  return { state, limit, cursor, invitationId };
}

function invitationActiveFrom(result, invitationId) {
  if (invitationId === null) return {};
  if (typeof result?.invitationActive !== 'boolean') {
    throw new Error('Invalid ticket list response');
  }
  return { invitationActive: result.invitationActive };
}

function validateTicketRows(rows) {
  if (!Array.isArray(rows)) throw new Error('Invalid ticket list response');
  const parsed = [];
  for (const row of rows) {
    if (!isPlainObject(row) || !validIdString(row.id)) throw new Error('Invalid ticket list response');
    const time = timestampMs(row.createdAt);
    if (time === null || typeof row.state !== 'string' || !STAFF_STATES.includes(row.state)) {
      throw new Error('Invalid ticket list response');
    }
    parsed.push({ row, time });
  }
  return parsed;
}

function validateCounts(counts) {
  if (!isPlainObject(counts)) return null;
  const expected = ['all', ...STAFF_STATES];
  if (Object.keys(counts).length !== expected.length || !expected.every(key => Object.hasOwn(counts, key))) {
    return null;
  }
  const result = {};
  let total = 0;
  for (const key of expected) {
    const value = counts[key];
    if (!Number.isInteger(value) || value < 0) return null;
    result[key] = value;
    if (key !== 'all') total += value;
  }
  return total === result.all ? result : null;
}

function validNextCursor(value) {
  return value === null || (typeof value === 'string' && value.length > 0 && value.length <= 1024 &&
    !/[\u0000-\u0020\u007f]/.test(value));
}

function isExtendedListResult(result) {
  return isPlainObject(result) && Object.hasOwn(result, 'counts') && Object.hasOwn(result, 'next');
}

function hostStartAvailable(store) {
  // Absence of explicit trusted metadata must never advertise host startup.
  return store.hostStartAvailable === true;
}

function ticketFrom(result) {
  return result && typeof result === 'object' && Object.hasOwn(result, 'ticket')
    ? result.ticket : result;
}

function publicTicketFrom(result) {
  const ticket = ticketFrom(result);
  if (!isPlainObject(ticket)) return ticket;
  return { ...ticket, code: null };
}

export function createTicketRateLimit({
  limit = RATE_LIMIT, windowMs = RATE_WINDOW_MS, maxEntries = RATE_MAX_ENTRIES, now = Date.now,
} = {}) {
  const buckets = new Map();
  return function allow(remoteAddress) {
    const key = typeof remoteAddress === 'string' && remoteAddress.length > 0 ? remoteAddress : 'unknown';
    const time = now();
    let bucket = buckets.get(key);
    if (bucket && bucket.resetAt <= time) {
      buckets.delete(key);
      bucket = null;
    }
    if (!bucket) {
      if (buckets.size >= maxEntries) {
        for (const [address, entry] of buckets) {
          if (entry.resetAt <= time) buckets.delete(address);
        }
        if (buckets.size >= maxEntries) buckets.delete(buckets.keys().next().value);
      }
      bucket = { count: 0, resetAt: time + windowMs };
      buckets.set(key, bucket);
    }
    if (bucket.count >= limit) return false;
    bucket.count += 1;
    return true;
  };
}

export async function createSupportPortals(directory) {
  const { createPublicPortals } = await import('./public-portals.mjs');
  const publicPortals = await createPublicPortals(directory);
  if (typeof publicPortals !== 'function') throw new Error('Invalid support public portals');
  return publicPortals;
}

export function createSupportRoutes({
  auth, registry, store, site, origin, memberIds, members, publicPortals = null,
} = {}) {
  if (!auth || !registry || !store || typeof site !== 'string' || site.length === 0 ||
      typeof origin !== 'string' || origin.length === 0) {
    throw new TypeError('Invalid support route dependencies');
  }
  const { scopedMembers, configuredMembers } = normalizeSupportMembers(members, memberIds);
  const allowPublicWrite = createTicketRateLimit();

  function readSession(member) {
    let session;
    try {
      session = registry.me(member);
    } catch {
      return null;
    }
    return isPlainObject(session) ? session : null;
  }

  function authorizeStaff(req) {
    const member = auth.member(req);
    if (!member) throw new RequestError(401, 'unauthenticated');
    if (!isPlainObject(member) || !validIdString(member.id)) throw new RequestError(403, 'forbidden');
    const session = readSession(member);
    const revisions = req.headersDistinct?.['x-rete-scope-revision'];
    if (!session || revisions?.length !== 1 || revisions[0] !== session.scopeRevision) {
      throw new RequestError(403, 'forbidden');
    }
    const label = eligibleSession(member, session, site, scopedMembers, Date.now());
    if (label === null) throw new RequestError(403, 'forbidden');
    return { id: member.id, label };
  }

  function freshTarget(actorId, id, now) {
    if (typeof id !== 'string' || id.length === 0 || id === actorId) return null;
    if (configuredMembers !== null) {
      const member = configuredMembers.get(id);
      if (!member) return null;
      const label = resolveSupportStaffLabel(registry, member, site, scopedMembers, now);
      return label === null ? null : { id, label };
    }
    if (!scopedMembers.has(id)) return null;
    if (typeof registry.consoleAuthority !== 'function') return null;
    let authority;
    try {
      authority = registry.consoleAuthority({ id });
    } catch {
      return null;
    }
    if (!validAuthorityFields(authority, 0)) return null;
    if (!authority.sites.includes(site)) return null;
    if (authority.role === 'admin') return { id, label: id };
    if (authority.role === 'delegate') {
      return validDelegateAuthority(authority, site, now) ? { id, label: id } : null;
    }
    if (authority.role === 'viewer' && authority.version === 0) return { id, label: id };
    return null;
  }

  function listTargets(actorId, now) {
    const ids = configuredMembers !== null ? [...configuredMembers.keys()] : [...scopedMembers];
    const seen = new Set();
    const targets = [];
    for (const id of ids) {
      if (typeof id !== 'string' || seen.has(id)) continue;
      seen.add(id);
      let target = null;
      try {
        target = freshTarget(actorId, id, now);
      } catch {
        // A registry read failure for one candidate must not hide other
        // eligible targets; the failing candidate is simply unknown.
        target = null;
      }
      if (target) targets.push(target);
    }
    targets.sort((left, right) => left.id < right.id ? -1 : left.id > right.id ? 1 : 0);
    return targets;
  }

  function capabilities(req, res) {
    if (req.method !== 'GET') {
      sendError(res, new RequestError(404, 'not-found'));
      return;
    }
    if (req.url !== CAPABILITIES || hasBody(req)) {
      sendError(res, new RequestError(400, 'invalid-request'));
      return;
    }
    json(res, 200, { enabled: true });
  }

  async function publicTicket(req) {
    if (req.method !== 'POST') throw new RequestError(404, 'not-found');
    if (req.url !== PUBLIC_TICKET) throw new RequestError(400, 'invalid-request');
    if (!allowPublicWrite(req.socket.remoteAddress)) throw new RequestError(429, 'rate-limited');
    requireOrigin(req, origin);
    const body = await readTicketBody(req, 'invalid-ticket');
    return { ticket: publicTicketFrom(store.customer(body)) };
  }

  async function staffTickets(req) {
    if (req.method !== 'POST') throw new RequestError(404, 'not-found');
    const first = authorizeStaff(req);
    if (req.url !== STAFF_TICKETS) throw new RequestError(400, 'invalid-request');
    requireOrigin(req, origin);
    let body;
    let current;
    try {
      body = await readTicketBody(req, 'invalid-ticket');
    } finally {
      current = authorizeStaff(req);
    }
    if (current.id !== first.id) throw new RequestError(403, 'forbidden');
    const staff = authorizeStaff(req);
    if (staff.id !== first.id) throw new RequestError(403, 'forbidden');
    const actor = { id: staff.id, site };
    if (body.action === 'list') {
      const query = validateListPayload(body);
      const listRequest = { action: 'list' };
      if (query.invitationId !== null) listRequest.invitationId = query.invitationId;
      let result = store.advisor(actor, listRequest);
      if (isExtendedListResult(result) &&
          !(query.state === 'all' && query.limit === DEFAULT_PAGE_SIZE && query.cursor === null)) {
        const stored = { action: 'list', state: query.state, limit: query.limit };
        if (query.cursor !== null) stored.cursor = body.cursor;
        if (query.invitationId !== null) stored.invitationId = query.invitationId;
        result = store.advisor(actor, stored);
      }
      const invitationField = invitationActiveFrom(result, query.invitationId);
      if (isExtendedListResult(result)) {
        const items = validateTicketRows(result.items).map(entry => entry.row);
        const counts = validateCounts(result.counts);
        if (counts === null || !validNextCursor(result.next)) throw new Error('Invalid ticket list response');
        return {
          items,
          counts,
          next: result.next,
          ...invitationField,
          targets: listTargets(staff.id, Date.now()),
          hostStartAvailable: hostStartAvailable(store),
        };
      }
      const base = Array.isArray(result) ? result : result?.items;
      if (!Array.isArray(base)) throw new Error('Invalid ticket list response');
      const rows = validateTicketRows(base);
      const counts = { all: 0 };
      for (const state of STAFF_STATES) counts[state] = 0;
      for (const entry of rows) {
        counts[entry.row.state] += 1;
        counts.all += 1;
      }
      const sorted = rows.slice().sort((left, right) => {
        if (left.time !== right.time) return right.time - left.time;
        return left.row.id < right.row.id ? 1 : left.row.id > right.row.id ? -1 : 0;
      });
      const filtered = query.state === 'all'
        ? sorted : sorted.filter(entry => entry.row.state === query.state);
      const after = query.cursor === null ? filtered : filtered.filter(entry =>
        entry.time < query.cursor.time ||
        (entry.time === query.cursor.time && entry.row.id < query.cursor.id));
      const page = after.slice(0, query.limit);
      const next = after.length > query.limit && page.length > 0
        ? encodeCursor(page[page.length - 1].row) : null;
      return {
        items: page.map(entry => entry.row),
        counts,
        next,
        ...invitationField,
        targets: listTargets(staff.id, Date.now()),
        hostStartAvailable: hostStartAvailable(store),
      };
    }
    if (body.action === 'handoff') {
      if (!validIdString(body.to) || body.to === actor.id ||
          freshTarget(staff.id, body.to, Date.now()) === null) {
        throw new RequestError(400, 'invalid-ticket');
      }
    }
    if (body.action === 'quality') return readTicketQuality(store, actor, body);
    const result = store.advisor(actor, body);
    if (body.action === 'invite') {
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Invalid ticket invitation response');
      }
      const invitation = { agentCode: result.agentCode, expiresAt: result.expiresAt };
      if (result.invitationId !== undefined) {
        if (typeof result.invitationId !== 'string' || !INVITATION_ID_PATTERN.test(result.invitationId)) {
          throw new Error('Invalid ticket invitation response');
        }
        invitation.invitationId = result.invitationId;
      }
      return invitation;
    }
    return { ticket: ticketFrom(result) };
  }

  return async function ticketRoute(req, res, address) {
    const path = address?.path;
    if (publicPortals !== null && req.method === 'GET' && portalPath(path)) {
      if (await publicPortals(req, res, path)) return true;
    }
    if (path === CAPABILITIES) {
      capabilities(req, res);
      return true;
    }
    if (path === PUBLIC_TICKET) {
      await respond(res, () => publicTicket(req));
      return true;
    }
    if (path === STAFF_TICKETS) {
      await respond(res, () => staffTickets(req));
      return true;
    }
    return false;
  };
}
