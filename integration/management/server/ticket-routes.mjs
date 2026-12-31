import { hasJsonType, json, readJson, RequestError } from './http.mjs';
import { readTicketQuality } from './ticket-quality.mjs';

const CAPABILITIES = '/api/support/capabilities';
const PUBLIC_TICKET = '/api/support/ticket';
const STAFF_TICKETS = '/api/management/support-tickets';
const BODY_LIMIT = 4096;
const RATE_LIMIT = 60;
const RATE_WINDOW_MS = 60_000;
const RATE_MAX_ENTRIES = 2048;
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

function allowsSite(session, site) {
  const sites = session?.scope?.sites;
  if (Array.isArray(sites)) return sites.some(item => item?.id === site || item === site);
  if (typeof sites === 'string') return sites === site;
  return Boolean(sites && typeof sites.has === 'function' && sites.has(site));
}

function authorizeStaff(auth, registry, site, req) {
  const member = auth.member(req);
  if (!member) throw new RequestError(401, 'unauthenticated');
  const session = registry.me(member);
  const revisions = req.headersDistinct['x-rete-scope-revision'];
  if (revisions?.length !== 1 || revisions[0] !== session?.scopeRevision ||
      session?.permissions?.clients !== true || !allowsSite(session, site) ||
      typeof member.id !== 'string' || member.id.length === 0) {
    throw new RequestError(403, 'forbidden');
  }
  return { id: member.id };
}

function ticketFrom(result) {
  return result && typeof result === 'object' && Object.hasOwn(result, 'ticket')
    ? result.ticket : result;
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
  auth, registry, store, site, origin, memberIds, publicPortals = null,
} = {}) {
  if (!auth || !registry || !store || typeof site !== 'string' || site.length === 0 ||
      typeof origin !== 'string' || origin.length === 0) {
    throw new TypeError('Invalid support route dependencies');
  }
  const scopedMembers = memberIds instanceof Set ? memberIds : new Set(memberIds ?? []);
  const allowPublicWrite = createTicketRateLimit();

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
    return { ticket: ticketFrom(store.customer(body)) };
  }

  async function staffTickets(req) {
    if (req.method !== 'POST') throw new RequestError(404, 'not-found');
    const first = authorizeStaff(auth, registry, site, req);
    if (req.url !== STAFF_TICKETS) throw new RequestError(400, 'invalid-request');
    requireOrigin(req, origin);
    let body;
    let current;
    try {
      body = await readTicketBody(req, 'invalid-ticket');
    } finally {
      current = authorizeStaff(auth, registry, site, req);
    }
    if (current.id !== first.id) throw new RequestError(403, 'forbidden');
    const actor = { id: current.id, site };
    if (body.action === 'handoff' &&
        (typeof body.to !== 'string' || body.to.length === 0 ||
          body.to === actor.id || !scopedMembers.has(body.to))) {
      throw new RequestError(400, 'invalid-ticket');
    }
    if (body.action === 'quality') return readTicketQuality(store, actor, body);
    const result = store.advisor(actor, body);
    if (body.action === 'list') {
      const items = Array.isArray(result) ? result : result?.items;
      if (!Array.isArray(items)) throw new Error('Invalid ticket list response');
      return { items };
    }
    if (body.action === 'invite') {
      if (!result || typeof result !== 'object' || Array.isArray(result)) {
        throw new Error('Invalid ticket invitation response');
      }
      return { agentCode: result.agentCode, expiresAt: result.expiresAt };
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
