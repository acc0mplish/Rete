import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { Readable } from 'node:stream';
import test from 'node:test';
import { createSupportRoutes, createSupportStaffCheck } from './ticket-routes.mjs';
import { openTicketStore } from './ticket-store.mjs';

const ORIGIN = 'https://console.example.test';
const PUBLIC_TICKET = '/api/support/ticket';
const STAFF_PATH = '/api/management/support-tickets';
const ISSUER = 'issuer';
const ISSUER_SUBJECT = id => `subject-${id}`;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_V4_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function member(id, label) {
  return { id, issuer: ISSUER, subject: ISSUER_SUBJECT(id), label, role: 'viewer', sites: ['site-a'] };
}

function session(id, label, {
  admin = false, clients = true, sites = ['site-a'], revision = 'rev-1', duty,
} = {}) {
  return {
    organization: { id: 'org', label: 'Org' },
    principal: { id, label, role: admin ? 'admin' : 'viewer' },
    permissions: { clients, organization: admin },
    scopeRevision: revision,
    ...(duty === undefined ? {} : { duty }),
    scope: { sites: sites.map(site => ({ id: site, label: site })), groups: [], os: [] },
    syncedAt: '2027-01-02T00:00:00.000Z',
  };
}

function duty(overrides = {}) {
  return {
    role: 'delegate', version: 1, grants: ['support'], devices: ['device-1'],
    until: null, pendingRevocation: false, sites: ['site-a'], ...overrides,
  };
}

function ticket(id, state, createdAt, extra = {}) {
  return { id, state, createdAt, title: `Ticket ${id}`, site: 'site-a', ...extra };
}

function createRegistry(sessions) {
  const state = new Map(Object.entries(sessions));
  const calls = [];
  return {
    state,
    calls,
    me(memberArg) {
      calls.push(memberArg?.id);
      const value = state.get(memberArg?.id);
      if (!value) throw Object.assign(new Error('no-membership'), { status: 403, code: 'no-membership' });
      if (value instanceof Error) throw value;
      return value;
    },
    consoleAuthority(memberArg) {
      const value = state.get(memberArg?.id);
      if (!value) return null;
      if (value.duty !== undefined) return { ...value.duty };
      return {
        role: value.permissions.organization ? 'admin' : 'viewer',
        version: 0,
        sites: value.scope.sites.map(site => site.id),
        devices: [],
        grants: [],
        until: null,
        pendingRevocation: false,
      };
    },
  };
}

function makeRequest({
  actorMember, body, revision = 'rev-1', method = 'POST', url = STAFF_PATH, origin = ORIGIN,
} = {}) {
  const payload = body === undefined ? Buffer.alloc(0) : Buffer.from(JSON.stringify(body));
  const req = Readable.from(payload.length > 0 ? [payload] : [], { objectMode: false });
  req.method = method;
  req.url = url;
  req.headers = {
    'content-type': 'application/json',
    'content-length': String(payload.length),
    'x-rete-scope-revision': revision,
    origin,
  };
  req.headersDistinct = {
    origin: [origin],
    'content-type': ['application/json'],
    'content-length': [String(payload.length)],
    'x-rete-scope-revision': [revision],
  };
  req.socket = { remoteAddress: '127.0.0.1' };
  req.actorMember = actorMember;
  return req;
}

function makeResponse() {
  const chunks = [];
  return {
    statusCode: 200,
    headers: {},
    body: '',
    headersSent: false,
    writableEnded: false,
    destroyed: false,
    setHeader(name, value) { this.headers[String(name).toLowerCase()] = value; },
    getHeader(name) { return this.headers[String(name).toLowerCase()]; },
    writeHead(status, headers) {
      this.statusCode = status;
      if (headers) {
        for (const [name, value] of Object.entries(headers)) this.setHeader(name, value);
      }
      this.headersSent = true;
      return this;
    },
    write(chunk) {
      chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      return true;
    },
    end(chunk) {
      if (chunk !== undefined && chunk !== null) {
        chunks.push(Buffer.isBuffer(chunk) ? chunk : Buffer.from(String(chunk)));
      }
      this.body = Buffer.concat(chunks).toString('utf8');
      this.writableEnded = true;
      return this;
    },
    destroy() { this.destroyed = true; },
  };
}

async function perform(route, req, path = STAFF_PATH) {
  const res = makeResponse();
  const handled = await route(req, res, { path });
  assert.equal(handled, true);
  assert.equal(res.destroyed, false);
  assert.equal(res.writableEnded, true);
  const payload = res.body.length > 0 ? JSON.parse(res.body) : null;
  return { status: res.statusCode, payload, headers: res.headers, body: res.body };
}

function containsIdentifier(value, needle, { skipUuids = false } = {}) {
  if (typeof value === 'string') {
    return !(skipUuids && UUID_RE.test(value) && value !== needle) && value.includes(needle);
  }
  if (Array.isArray(value)) {
    return value.some(entry => containsIdentifier(entry, needle, { skipUuids }));
  }
  if (value && typeof value === 'object') {
    return Object.entries(value).some(
      ([key, entry]) => key.includes(needle)
        || containsIdentifier(entry, needle, { skipUuids }),
    );
  }
  return false;
}

function createFixture({
  sessions, tickets = [], members, memberIds, handlers = {}, auth, store: realStore, registry: realRegistry,
} = {}) {
  const registry = realRegistry ?? createRegistry(sessions);
  const advisorCalls = [];
  const store = realStore ?? {
    customer(body) { return { ticket: body }; },
    advisor(actor, body) {
      advisorCalls.push({ actor, body });
      if (Object.hasOwn(handlers, body.action)) return handlers[body.action](actor, body);
      if (body.action === 'list') {
        return { items: tickets.filter(item => item.site === actor.site) };
      }
      if (body.action === 'handoff') return { ticket: { id: 't1', state: 'assigned', to: body.to } };
      if (body.action === 'claim') return { ticket: { id: body.id, state: 'assigned', assignee: actor.id } };
      if (body.action === 'invite') {
        return { agentCode: '4821', expiresAt: '2027-01-02T01:00:00.000Z', internal: 'hidden' };
      }
      throw Object.assign(new Error('invalid'), { status: 400, code: 'invalid-ticket' });
    },
  };
  const authImpl = auth ?? { member(req) { return req.actorMember; } };
  const route = createSupportRoutes({
    auth: authImpl,
    registry,
    store,
    site: 'site-a',
    origin: ORIGIN,
    ...(members === undefined ? {} : { members }),
    ...(memberIds === undefined ? {} : { memberIds }),
  });
  return { route, registry, store, advisorCalls };
}

test('support-only delegate lists same-site tickets with full-site counts and safe fresh targets', async () => {
  const alice = member('alice', 'Alice Support');
  const bob = member('bob', 'Bob Support');
  const carol = member('carol', 'Carol Other Site');
  const dave = member('dave', 'Dave Reports');
  const root = member('root', 'Root Admin');
  const eve = member('eve', 'Eve Legacy');
  const members = [alice, bob, carol, dave, root, eve];
  const sessions = {
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob Support', { clients: false, sites: [], duty: duty() }),
    carol: session('carol', 'Carol Other Site', {
      clients: false, sites: [], duty: duty({ sites: ['site-b'] }),
    }),
    dave: session('dave', 'Dave Reports', { duty: duty({ grants: ['reports'] }) }),
    root: session('root', 'Root Admin', { admin: true }),
    eve: session('eve', 'Eve Legacy', { clients: true }),
  };
  const tickets = [
    ticket('t1', 'waiting', '2027-01-02T00:00:03.000Z'),
    ticket('t2', 'active', '2027-01-02T00:00:02.000Z'),
    ticket('t3', 'waiting', '2027-01-02T00:00:01.000Z', { site: 'site-b' }),
  ];
  const { route } = createFixture({ sessions, tickets, members, memberIds: new Set(['eve']) });
  const result = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.items.map(item => item.id), ['t1', 't2']);
  assert.equal(result.payload.items.some(item => item.site === 'site-b'), false);
  assert.deepEqual(result.payload.counts, {
    all: 2, waiting: 1, assigned: 0, active: 1, cancelled: 0, closed: 0, expired: 0,
  });
  assert.equal(result.payload.next, null);
  assert.deepEqual(result.payload.targets, [
    { id: 'bob', label: 'Bob Support' },
    { id: 'eve', label: 'Eve Legacy' },
    { id: 'root', label: 'Root Admin' },
  ]);
  for (const target of result.payload.targets) {
    assert.deepEqual(Object.keys(target).sort(), ['id', 'label']);
  }
});

test('authorization rejects reports-only delegates, explicit nonstaff viewers, employees, and cross-site delegates', async () => {
  const alice = member('alice', 'Alice');
  const dave = member('dave', 'Dave');
  const frank = member('frank', 'Frank');
  const gina = member('gina', 'Gina');
  const cross = member('cross', 'Cross');
  const weird = member('weird', 'Weird');
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, duty: duty() }),
    dave: session('dave', 'Dave', { clients: true, duty: duty({ grants: ['reports'] }) }),
    frank: session('frank', 'Frank', {
      clients: true, duty: duty({ role: 'viewer', grants: ['support'] }),
    }),
    gina: session('gina', 'Gina', { clients: false, duty: duty({ role: 'employee' }) }),
    cross: session('cross', 'Cross', {
      clients: false, sites: ['site-a', 'site-b'], duty: duty({ sites: ['site-b'] }),
    }),
    weird: session('weird', 'Weird', { clients: true, duty: { ...duty(), pendingRevocation: 'no' } }),
  };
  const { route, advisorCalls } = createFixture({
    sessions,
    tickets: [ticket('t1', 'waiting', '2027-01-02T00:00:01.000Z')],
    members: [alice, dave, frank, gina, cross, weird],
    memberIds: new Set(['frank', 'gina']),
  });
  for (const [actor, expected] of [[dave, 403], [frank, 403], [gina, 403], [cross, 403], [weird, 403]]) {
    const result = await perform(route, makeRequest({ actorMember: actor, body: { action: 'list' } }));
    assert.equal(result.status, expected, actor.id);
    assert.equal(result.payload.error, expected === 403 ? 'forbidden' : 'invalid-ticket');
  }
  assert.equal(advisorCalls.length, 0);
});

test('legacy memberIds viewers, admin, scope revision, and post-await authorization', async () => {
  const eve = member('eve', 'Eve');
  const root = member('root', 'Root');
  const sessions = {
    eve: session('eve', 'Eve', { clients: true }),
    root: session('root', 'Root', { admin: true }),
  };
  const { route, registry } = createFixture({
    sessions,
    tickets: [ticket('t1', 'waiting', '2027-01-02T00:00:01.000Z')],
    members: [eve, root],
    memberIds: new Set(['eve']),
  });
  assert.equal((await perform(route, makeRequest({ actorMember: eve, body: { action: 'list' } }))).status, 200);
  registry.state.set('eve', session('eve', 'Eve', { clients: true, revision: 'rev-2' }));
  assert.equal((await perform(route, makeRequest({
    actorMember: eve, body: { action: 'list' }, revision: 'rev-1',
  }))).status, 403);
  assert.equal((await perform(route, makeRequest({
    actorMember: eve, body: { action: 'list' }, revision: 'rev-2',
  }))).status, 200);
  assert.equal((await perform(route, makeRequest({
    actorMember: root, body: { action: 'list' },
  }))).status, 200);
  assert.equal((await perform(route, makeRequest({
    actorMember: undefined, body: { action: 'list' },
  }))).status, 401);

  const { route: noLegacy } = createFixture({
    sessions: { eve: session('eve', 'Eve', { clients: true }) },
    members: [eve],
    memberIds: new Set(),
  });
  assert.equal((await perform(noLegacy, makeRequest({ actorMember: eve, body: { action: 'list' } }))).status, 403);

  let calls = 0;
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const { route: flipped } = createFixture({
    sessions: {
      alice: session('alice', 'Alice', { clients: false, duty: duty() }),
      bob: session('bob', 'Bob', { clients: false, duty: duty() }),
    },
    members: [alice, bob],
    auth: {
      member() {
        calls += 1;
        return calls === 1 ? alice : bob;
      },
    },
  });
  const afterAwait = await perform(flipped, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(afterAwait.status, 403);
  assert.ok(calls >= 2);
});

test('delegate expiry, pending revocation, and malformed sessions fail closed', async () => {
  const alice = member('alice', 'Alice');
  const expired = member('expired', 'Expired');
  const revoked = member('revoked', 'Revoked');
  const missing = member('missing', 'Missing');
  const orphan = member('orphan', 'Orphan');
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, duty: duty() }),
    expired: session('expired', 'Expired', {
      clients: false, duty: duty({ until: Date.now() - 10 }),
    }),
    revoked: session('revoked', 'Revoked', {
      clients: false, duty: duty({ pendingRevocation: true }),
    }),
    missing: session('missing', 'Missing', { clients: false }),
    orphan: session('orphan', 'Orphan', {
      clients: false,
      duty: {
        role: 'delegate', version: 1, grants: ['support'], devices: ['device-1'],
        pendingRevocation: false, sites: ['site-a'],
      },
    }),
  };
  const { route } = createFixture({
    sessions,
    tickets: [ticket('t1', 'waiting', '2027-01-02T00:00:01.000Z')],
    members: [alice, expired, revoked, missing, orphan],
  });
  assert.equal((await perform(route, makeRequest({ actorMember: expired, body: { action: 'list' } }))).status, 403);
  assert.equal((await perform(route, makeRequest({ actorMember: revoked, body: { action: 'list' } }))).status, 403);
  assert.equal((await perform(route, makeRequest({ actorMember: missing, body: { action: 'list' } }))).status, 403);
  assert.equal((await perform(route, makeRequest({ actorMember: orphan, body: { action: 'list' } }))).status, 403);
});

test('handoff validates fresh target authority and rejects self, reports-only, and revoked targets', async () => {
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const carol = member('carol', 'Carol');
  const rita = member('rita', 'Rita');
  const members = [alice, bob, carol, rita];
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob', { clients: false, sites: [], duty: duty() }),
    carol: session('carol', 'Carol', { clients: true, duty: duty({ grants: ['reports'] }) }),
    rita: session('rita', 'Rita', { clients: false, sites: [], duty: duty() }),
  };
  const { route, registry, advisorCalls } = createFixture({
    sessions,
    tickets: [ticket('t1', 'waiting', '2027-01-02T00:00:01.000Z')],
    members,
  });
  const ok = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
  }));
  assert.equal(ok.status, 200);
  assert.deepEqual(ok.payload, { ticket: { id: 't1', state: 'assigned', to: 'bob' } });
  assert.deepEqual(advisorCalls.at(-1).actor, { id: 'alice', site: 'site-a' });

  for (const to of ['alice', 'carol', 'rita-unknown', '']) {
    const result = await perform(route, makeRequest({
      actorMember: alice, body: { action: 'handoff', id: 't1', to },
    }));
    assert.equal(result.status, 400, to);
    assert.equal(result.payload.error, 'invalid-ticket');
  }
  registry.state.set('rita', session('rita', 'Rita', {
    clients: false, duty: duty({ pendingRevocation: true }),
  }));
  const before = advisorCalls.length;
  const revoked = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'rita' },
  }));
  assert.equal(revoked.status, 400);
  assert.equal(advisorCalls.length, before);
  const listed = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.payload.targets, [{ id: 'bob', label: 'Bob' }]);
});

test('legacy memberIds handoff remains bounded to eligible listed targets', async () => {
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const sessions = {
    alice: session('alice', 'Alice', { clients: true }),
    bob: session('bob', 'Bob', { clients: true }),
  };
  const { route, registry } = createFixture({ sessions, memberIds: new Set(['alice', 'bob']) });
  const ok = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
  }));
  assert.equal(ok.status, 200);
  const outside = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'zed' },
  }));
  assert.equal(outside.status, 400);
  const listed = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.payload.targets, [{ id: 'bob', label: 'bob' }]);

  delete registry.consoleAuthority;
  const noAuthority = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
  }));
  assert.equal(noAuthority.status, 400);
  const noTargets = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(noTargets.status, 200);
  assert.deepEqual(noTargets.payload.targets, []);

  registry.consoleAuthority = () => { throw new Error('registry unavailable'); };
  const threw = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
  }));
  assert.equal(threw.status, 400);
});

test('list counts are independent of state and cursor, and keyset cursor pages are stable', async () => {
  const alice = member('alice', 'Alice');
  const sessions = { alice: session('alice', 'Alice', { clients: false, duty: duty() }) };
  const tickets = [
    ticket('w1', 'waiting', '2027-01-02T00:00:00.005Z'),
    ticket('w2', 'waiting', '2027-01-02T00:00:00.004Z'),
    ticket('a1', 'active', '2027-01-02T00:00:00.003Z'),
    ticket('w3', 'waiting', '2027-01-02T00:00:00.002Z'),
    ticket('w4', 'waiting', '2027-01-02T00:00:00.001Z'),
    ticket('c1', 'closed', '2027-01-02T00:00:00.000Z'),
  ];
  const { route } = createFixture({ sessions, tickets, members: [alice] });
  const fullCounts = {
    all: 6, waiting: 4, assigned: 0, active: 1, cancelled: 0, closed: 1, expired: 0,
  };
  const first = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', state: 'waiting', limit: 2 },
  }));
  assert.equal(first.status, 200);
  assert.deepEqual(first.payload.items.map(item => item.id), ['w1', 'w2']);
  assert.deepEqual(first.payload.counts, fullCounts);
  assert.equal(typeof first.payload.next, 'string');

  const second = await perform(route, makeRequest({
    actorMember: alice, body: {
      action: 'list', state: 'waiting', limit: 2, cursor: first.payload.next,
    },
  }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.payload.items.map(item => item.id), ['w3', 'w4']);
  assert.deepEqual(second.payload.counts, fullCounts);
  assert.equal(second.payload.next, null);

  const filtered = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', state: 'active' },
  }));
  assert.equal(filtered.status, 200);
  assert.deepEqual(filtered.payload.items.map(item => item.id), ['a1']);
  assert.deepEqual(filtered.payload.counts, fullCounts);
  assert.equal(filtered.payload.next, null);

  const tied = createFixture({
    sessions,
    members: [alice],
    tickets: [
      ticket('a', 'waiting', '2027-01-02T00:00:00.000Z'),
      ticket('b', 'waiting', '2027-01-02T00:00:00.000Z'),
    ],
  });
  const tiedFirst = await perform(tied.route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 1 },
  }));
  assert.deepEqual(tiedFirst.payload.items.map(item => item.id), ['b']);
  const tiedSecond = await perform(tied.route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 1, cursor: tiedFirst.payload.next },
  }));
  assert.deepEqual(tiedSecond.payload.items.map(item => item.id), ['a']);
  assert.equal(tiedSecond.payload.next, null);
});

test('list default page size is 50, cap is 100, and payload/cursor validation fails closed', async () => {
  const alice = member('alice', 'Alice');
  const sessions = { alice: session('alice', 'Alice', { clients: false, duty: duty() }) };
  const tickets = Array.from({ length: 120 }, (_, index) => ticket(
    `t${String(index).padStart(3, '0')}`,
    'waiting',
    new Date(Date.UTC(2027, 0, 2, 0, 0, index)).toISOString(),
  ));
  const { route } = createFixture({ sessions, tickets, members: [alice] });
  const defaultPage = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(defaultPage.status, 200);
  assert.equal(defaultPage.payload.items.length, 50);
  assert.equal(defaultPage.payload.counts.all, 120);
  assert.equal(typeof defaultPage.payload.next, 'string');

  const capPage = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 1000 },
  }));
  assert.equal(capPage.status, 200);
  assert.equal(capPage.payload.items.length, 100);
  assert.equal(typeof capPage.payload.next, 'string');

  const exactCap = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 100 },
  }));
  assert.equal(exactCap.status, 200);
  assert.equal(exactCap.payload.items.length, 100);

  for (const body of [
    { action: 'list', limit: 0 },
    { action: 'list', limit: -1 },
    { action: 'list', limit: 1.5 },
    { action: 'list', limit: '10' },
    { action: 'list', state: 'pending' },
    { action: 'list', extra: true },
    { action: 'list', cursor: 'not-a-valid-cursor' },
    { action: 'list', cursor: Buffer.from(JSON.stringify({ v: 1, createdAt: '2027-01-02T00:00:00.000Z', id: 't1', extra: 'x' })).toString('base64url') },
    { action: 'list', cursor: Buffer.from('[]').toString('base64url') },
    { action: 'list', cursor: Buffer.from(JSON.stringify({ v: 1, createdAt: -1, id: 't1' })).toString('base64url') },
    { action: 'list', cursor: Buffer.from(JSON.stringify({ v: 1, createdAt: 1.5, id: 't1' })).toString('base64url') },
    { action: 'list', cursor: Buffer.from(JSON.stringify({ v: 1, createdAt: Number.MAX_SAFE_INTEGER + 1, id: 't1' })).toString('base64url') },
  ]) {
    const result = await perform(route, makeRequest({ actorMember: alice, body }));
    assert.equal(result.status, 400, JSON.stringify(body));
    assert.equal(result.payload.error, 'invalid-ticket');
  }
});

test('malformed store rows and extended store results fail closed or pass through safely', async () => {
  const alice = member('alice', 'Alice');
  const sessions = { alice: session('alice', 'Alice', { clients: false, duty: duty() }) };
  const malformed = createFixture({
    sessions,
    members: [alice],
    tickets: [ticket('bad', 'unknown', '2027-01-02T00:00:00.000Z')],
  });
  const bad = await perform(malformed.route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(bad.status, 503);
  assert.equal(bad.payload.error, 'unavailable');

  const counts = {
    all: 1, waiting: 1, assigned: 0, active: 0, cancelled: 0, closed: 0, expired: 0,
  };
  const extended = createFixture({
    sessions,
    members: [alice],
    handlers: {
      list: () => ({ items: [ticket('t1', 'waiting', '2027-01-02T00:00:00.000Z')], counts, next: 'next-token' }),
    },
  });
  const result = await perform(extended.route, makeRequest({
    actorMember: alice, body: { action: 'list', state: 'waiting', limit: 10 },
  }));
  assert.equal(result.status, 200);
  assert.deepEqual(result.payload.items.map(item => item.id), ['t1']);
  assert.deepEqual(result.payload.counts, counts);
  assert.equal(result.payload.next, 'next-token');
});

test('numeric epoch timestamps require finite nonnegative safe integers and support zero in keysets', async () => {
  const alice = member('alice', 'Alice');
  const sessions = { alice: session('alice', 'Alice', { clients: false, duty: duty() }) };
  const numeric = createFixture({
    sessions,
    members: [alice],
    tickets: [
      ticket('zero', 'waiting', 0),
      ticket('newest', 'waiting', 1_800_000_000_001),
    ],
  });
  const first = await perform(numeric.route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 1 },
  }));
  assert.equal(first.status, 200);
  assert.deepEqual(first.payload.items.map(item => item.id), ['newest']);
  assert.equal(first.payload.items[0].createdAt, 1_800_000_000_001);
  assert.equal(typeof first.payload.next, 'string');

  const second = await perform(numeric.route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 1, cursor: first.payload.next },
  }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.payload.items.map(item => item.id), ['zero']);
  assert.equal(second.payload.items[0].createdAt, 0);
  assert.equal(second.payload.next, null);

  for (const bad of [-1, 1.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 1, 'not-a-date']) {
    const invalid = createFixture({
      sessions,
      members: [alice],
      tickets: [ticket('bad', 'waiting', bad)],
    });
    const result = await perform(invalid.route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
    assert.equal(result.status, 503, String(bad));
    assert.equal(result.payload.error, 'unavailable');
  }
});

test('SQLite ticket-store numeric rows list, paginate, claim, and handoff through routes', async (t) => {
  const alice = member('alice', 'Alice Support');
  const bob = member('bob', 'Bob Support');
  const sessions = {
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob Support', { clients: false, sites: [], duty: duty() }),
  };
  let now = 0;
  const store = openTicketStore({
    filename: ':memory:', site: 'site-a', now: () => now, members: [alice.id, bob.id],
  });
  t.after(() => store.close());
  const created = [];
  for (const key of ['key-one', 'key-two', 'key-three']) {
    const reply = store.customer({
      action: 'create', key, topic: 'apple', name: '', note: '', agentCode: '',
    });
    assert.equal(typeof reply.ticket.createdAt, 'number');
    created.push(reply.ticket);
    now += 1_000;
  }
  assert.equal(created[0].createdAt, 0);
  const { route } = createFixture({
    sessions, members: [alice, bob], memberIds: new Set([alice.id, bob.id]), store,
  });

  const first = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 2 },
  }));
  assert.equal(first.status, 200);
  assert.equal(first.payload.hostStartAvailable, true);
  assert.deepEqual(first.payload.items.map(item => item.id), [created[2].id, created[1].id]);
  assert.equal(first.payload.items[0].createdAt, 2_000);
  assert.equal(first.payload.items[1].createdAt, 1_000);
  assert.deepEqual(first.payload.counts, {
    all: 3, waiting: 3, assigned: 0, active: 0, cancelled: 0, closed: 0, expired: 0,
  });
  assert.equal(typeof first.payload.next, 'string');

  const second = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', limit: 2, cursor: first.payload.next },
  }));
  assert.equal(second.status, 200);
  assert.deepEqual(second.payload.items.map(item => item.id), [created[0].id]);
  assert.equal(second.payload.items[0].createdAt, 0);
  assert.equal(second.payload.next, null);

  const claim = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'claim', id: created[0].id, version: created[0].version },
  }));
  assert.equal(claim.status, 200);
  assert.equal(claim.payload.ticket.state, 'assigned');
  assert.equal(claim.payload.ticket.ownerId, alice.id);
  assert.equal(claim.payload.ticket.createdAt, 0);

  const handoff = await perform(route, makeRequest({
    actorMember: alice,
    body: {
      action: 'handoff', id: created[0].id,
      version: claim.payload.ticket.version, to: bob.id,
    },
  }));
  assert.equal(handoff.status, 200);
  assert.equal(handoff.payload.ticket.state, 'assigned');
  assert.equal(handoff.payload.ticket.ownerId, bob.id);
  assert.equal(handoff.payload.ticket.version, claim.payload.ticket.version + 1);
  assert.equal(handoff.payload.ticket.createdAt, 0);
});

test('createSupportStaffCheck enforces trusted allowlists, live sessions, and revocation', () => {
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const carol = member('carol', 'Carol');
  const dave = member('dave', 'Dave');
  const frank = member('frank', 'Frank');
  const gina = member('gina', 'Gina');
  const root = member('root', 'Root');
  const missing = member('missing', 'Missing');
  const unauthorized = member('unauthorized', 'Unauthorized');
  const down = member('down', 'Down');
  const members = [alice, bob, carol, dave, frank, gina, root, missing, unauthorized, down];
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob', { clients: true }),
    carol: session('carol', 'Carol', { clients: true }),
    dave: session('dave', 'Dave', { clients: true, duty: duty({ grants: ['reports'] }) }),
    frank: session('frank', 'Frank', { clients: true, duty: duty({ role: 'viewer', grants: ['support'] }) }),
    gina: session('gina', 'Gina', { clients: false, sites: [], duty: duty({ role: 'employee' }) }),
    root: session('root', 'Root', { admin: true }),
    unauthorized: Object.assign(new Error('unauthenticated'), { status: 401, code: 'unauthenticated' }),
    down: new Error('database unavailable'),
  };
  const registry = createRegistry(sessions);
  const isStaffEligible = createSupportStaffCheck({
    registry, site: 'site-a', members, memberIds: new Set(['bob', 'frank']),
  });
  assert.equal(isStaffEligible('alice'), true);
  assert.equal(isStaffEligible('root'), true);
  assert.equal(isStaffEligible('bob'), true);
  assert.equal(isStaffEligible('carol'), false);
  assert.equal(isStaffEligible('dave'), false);
  assert.equal(isStaffEligible('frank'), false);
  assert.equal(isStaffEligible('gina'), false);
  assert.equal(isStaffEligible('missing'), false);
  assert.equal(isStaffEligible('unauthorized'), false);
  assert.equal(isStaffEligible('not-configured'), false);
  assert.equal(isStaffEligible(''), false);
  assert.equal(isStaffEligible(null), false);
  assert.throws(() => isStaffEligible('down'), /database unavailable/);

  registry.state.set('alice', session('alice', 'Alice', {
    clients: false, sites: [], duty: duty({ until: Date.now() - 1 }),
  }));
  registry.state.set('bob', session('bob', 'Bob', { clients: true, duty: duty({ pendingRevocation: true }) }));
  assert.equal(isStaffEligible('alice'), false);
  assert.equal(isStaffEligible('bob'), false);
});

test('SQLite store shares staff eligibility for empty and populated lists with allowlist and revoked targets', async (t) => {
  const alice = member('alice', 'Alice Support');
  const bob = member('bob', 'Bob Support');
  const carol = member('carol', 'Carol Viewer');
  const members = [alice, bob, carol];
  const sessions = {
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob Support', { clients: false, sites: [], duty: duty() }),
    carol: session('carol', 'Carol Viewer', { clients: true }),
  };
  const registry = createRegistry(sessions);
  let now = 0;
  const isStaffEligible = createSupportStaffCheck({
    registry, site: 'site-a', members, memberIds: new Set([alice.id, bob.id]),
  });
  const store = openTicketStore({
    filename: ':memory:', site: 'site-a', now: () => now, members: [alice.id, bob.id],
    isStaffEligible,
  });
  t.after(() => store.close());
  const { route } = createFixture({
    registry, store, members, memberIds: new Set([alice.id, bob.id]),
  });

  const empty = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(empty.status, 200);
  assert.equal(empty.payload.hostStartAvailable, true);
  assert.deepEqual(empty.payload.items, []);
  assert.equal(empty.payload.counts.all, 0);
  assert.equal(empty.payload.next, null);
  assert.deepEqual(empty.payload.targets, [{ id: 'bob', label: 'Bob Support' }]);
  assert.deepEqual(Object.keys(empty.payload.targets[0]).sort(), ['id', 'label']);

  const createBody = {
    action: 'create', key: 'key-one', topic: 'apple', name: '', note: '', agentCode: '',
  };
  const created = store.customer(createBody).ticket;
  assert.equal(created.state, 'waiting');
  assert.equal(created.ownerId, null);
  assert.equal(store.customer(createBody).ticket.id, created.id);
  assert.throws(
    () => store.customer({ ...createBody, topic: 'banana' }),
    (error) => {
      assert.equal(error.status, 409);
      assert.equal(error.code, 'conflict');
      return true;
    },
  );
  assert.throws(
    () => store.customer({ ...createBody, key: '' }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'invalid_request');
      return true;
    },
  );
  now += 1_000;
  const populated = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(populated.status, 200);
  assert.deepEqual(populated.payload.items.map(item => item.id), [created.id]);
  assert.equal(populated.payload.items[0].state, 'waiting');
  assert.equal(populated.payload.items[0].ownerId, null);
  assert.deepEqual(populated.payload.targets, [{ id: 'bob', label: 'Bob Support' }]);
  assert.deepEqual(Object.keys(populated.payload.targets[0]).sort(), ['id', 'label']);

  const claim = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'claim', id: created.id, version: created.version },
  }));
  assert.equal(claim.status, 200);
  assert.equal(claim.payload.ticket.state, 'assigned');
  assert.equal(claim.payload.ticket.ownerId, alice.id);
  const handoff = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'handoff', id: created.id, version: claim.payload.ticket.version, to: bob.id },
  }));
  assert.equal(handoff.status, 200);
  assert.equal(handoff.payload.ticket.state, 'assigned');
  assert.equal(handoff.payload.ticket.ownerId, bob.id);

  const permissions = {
    allowViewScreen: true,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  };
  const issue = await perform(route, makeRequest({
    url: PUBLIC_TICKET,
    body: {
      action: 'issue', key: 'key-one', version: handoff.payload.ticket.version,
      ownerId: bob.id, permissions,
    },
  }), PUBLIC_TICKET);
  assert.equal(issue.status, 200);
  const issued = issue.payload.ticket;
  assert.equal(issued.state, 'assigned');
  assert.equal(issued.ownerId, bob.id);
  assert.equal(issued.version, handoff.payload.ticket.version + 1);
  assert.equal(issued.permissions.allowViewScreen, true);
  assert.deepEqual(issued.permissions, permissions);
  assert.equal(issued.code, null);
  assert.equal(typeof issued.codeExpiresAt, 'number');
  assert.ok(Number.isFinite(issued.codeExpiresAt) && issued.codeExpiresAt > now);
  const customerStatus = await perform(route, makeRequest({
    url: PUBLIC_TICKET,
    body: { action: 'status', key: 'key-one' },
  }), PUBLIC_TICKET);
  assert.equal(customerStatus.status, 200);
  assert.equal(customerStatus.payload.ticket.state, 'assigned');
  assert.equal(customerStatus.payload.ticket.ownerId, bob.id);
  assert.equal(customerStatus.payload.ticket.code, null);
  assert.equal(customerStatus.payload.ticket.codeExpiresAt, issued.codeExpiresAt);
  assert.deepEqual(customerStatus.payload.ticket.permissions, permissions);
  assert.equal(customerStatus.payload.ticket.consentState, 'granted');
  const ownerView = await perform(route, makeRequest({
    actorMember: bob, body: { action: 'list' },
  }));
  assert.equal(ownerView.status, 200);
  const ownerTicket = ownerView.payload.items.find(item => item.id === created.id);
  assert.ok(ownerTicket);
  assert.match(ownerTicket.code, /^[0-9]{8}$/);
  assert.equal(ownerTicket.codeExpiresAt, issued.codeExpiresAt);
  assert.deepEqual(ownerTicket.permissions, permissions);
  assert.equal(issue.body.includes(ownerTicket.code), false);
  assert.equal(customerStatus.body.includes(ownerTicket.code), false);
  const oldOwnerStart = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'start', id: created.id, version: issued.version },
  }));
  assert.equal(oldOwnerStart.status, 404);
  assert.deepEqual(oldOwnerStart.payload, { error: 'not-found' });
  const ownerStart = await perform(route, makeRequest({
    actorMember: bob, body: { action: 'start', id: created.id, version: issued.version },
  }));
  assert.equal(ownerStart.status, 200);
  assert.equal(ownerStart.payload.ticket.state, 'active');
  assert.equal(ownerStart.payload.ticket.ownerId, bob.id);
  assert.equal(ownerStart.payload.ticket.version, issued.version + 1);

  const second = store.customer({
    action: 'create', key: 'key-two', topic: 'apple', name: '', note: '', agentCode: '',
  }).ticket;
  now += 1_000;
  const claimSecond = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'claim', id: second.id, version: second.version },
  }));
  assert.equal(claimSecond.status, 200);
  const notAllowlisted = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'handoff', id: second.id, version: claimSecond.payload.ticket.version, to: carol.id },
  }));
  assert.equal(notAllowlisted.status, 400);
  assert.deepEqual(notAllowlisted.payload, { error: 'invalid-ticket' });
  registry.state.set('bob', session('bob', 'Bob Support', {
    clients: false, sites: [], duty: duty({ pendingRevocation: true }),
  }));
  assert.equal(isStaffEligible(bob.id), false);
  const revoked = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'handoff', id: second.id, version: claimSecond.payload.ticket.version, to: bob.id },
  }));
  assert.equal(revoked.status, 400);
  assert.deepEqual(revoked.payload, { error: 'invalid-ticket' });
  const afterRevoke = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(afterRevoke.status, 200);
  assert.deepEqual(afterRevoke.payload.targets, []);
  const offboarded = afterRevoke.payload.items.find(item => item.id === created.id);
  assert.ok(offboarded);
  assert.equal(offboarded.state, 'waiting');
  assert.equal(offboarded.ownerId, null);

  const gated = openTicketStore({
    filename: ':memory:', site: 'site-a', now: () => now, members: [alice.id, bob.id],
    isStaffEligible: id => id !== bob.id,
  });
  t.after(() => gated.close());
  const gatedTicket = gated.customer({
    action: 'create', key: 'key-gated', topic: 'apple', name: '', note: '', agentCode: '',
  }).ticket;
  const gatedClaim = gated.advisor(
    { id: alice.id, site: 'site-a' },
    { action: 'claim', id: gatedTicket.id, version: gatedTicket.version },
  ).ticket;
  assert.throws(
    () => gated.advisor(
      { id: alice.id, site: 'site-a' },
      { action: 'handoff', id: gatedTicket.id, version: gatedClaim.version, to: bob.id },
    ),
    (error) => {
      assert.equal(error.status, 404);
      assert.equal(error.code, 'not_found');
      assert.match(error.message, /not an eligible staff member/);
      return true;
    },
  );
});

test('existing claim, invite, and error semantics are retained', async () => {
  const alice = member('alice', 'Alice');
  const sessions = { alice: session('alice', 'Alice', { clients: false, duty: duty() }) };
  const { route, advisorCalls } = createFixture({
    sessions,
    members: [alice],
    handlers: {
      conflict: () => { throw Object.assign(new Error('conflict'), { status: 409, code: 'conflict' }); },
    },
  });
  const claim = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'claim', id: 't1' },
  }));
  assert.equal(claim.status, 200);
  assert.deepEqual(claim.payload, { ticket: { id: 't1', state: 'assigned', assignee: 'alice' } });
  assert.deepEqual(advisorCalls.at(-1).actor, { id: 'alice', site: 'site-a' });
  assert.deepEqual(advisorCalls.at(-1).body, { action: 'claim', id: 't1' });

  const invite = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'invite' },
  }));
  assert.equal(invite.status, 200);
  assert.deepEqual(invite.payload, { agentCode: '4821', expiresAt: '2027-01-02T01:00:00.000Z' });

  const conflict = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'conflict' },
  }));
  assert.equal(conflict.status, 409);
  assert.deepEqual(conflict.payload, { error: 'conflict' });
});

function withoutField(value, field) {
  const copy = { ...value };
  delete copy[field];
  return copy;
}

test('createSupportStaffCheck maps malformed or unavailable sessions to unknown, never false or true', () => {
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob', { clients: false, sites: [], duty: duty() }),
  };
  const registry = createRegistry(sessions);
  const originalMe = registry.me.bind(registry);
  let override;
  let hasOverride = false;
  registry.me = (memberArg) => {
    if (memberArg?.id === 'alice' && hasOverride) return override;
    return originalMe(memberArg);
  };
  const isStaffEligible = createSupportStaffCheck({
    registry, site: 'site-a', members: [alice, bob],
  });
  assert.equal(isStaffEligible('alice'), true);

  const valid = () => session('alice', 'Alice', {
    clients: false, sites: [], duty: duty(),
  });
  const malformedResponses = [
    null,
    undefined,
    'not-an-object',
    withoutField(valid(), 'principal'),
    withoutField(valid(), 'permissions'),
    withoutField(valid(), 'scope'),
    { ...valid(), scope: { groups: [], os: [] } },
    { ...valid(), duty: { ...duty(), pendingRevocation: 'no' } },
    (() => {
      const value = valid();
      delete value.duty.until;
      return value;
    })(),
    { ...valid(), principal: { ...valid().principal, id: 'wrong-principal' } },
  ];
  for (const response of malformedResponses) {
    override = response;
    hasOverride = true;
    const verdict = isStaffEligible('alice');
    assert.notEqual(verdict, false, 'malformed response must not be an authoritative denial');
    assert.notEqual(verdict, true, 'malformed response must not authorize');
    assert.equal(verdict, null);
  }

  hasOverride = false;
  registry.state.set('alice', Object.assign(new Error('no-membership'), {
    status: 403, code: 'no-membership',
  }));
  assert.equal(isStaffEligible('alice'), false, 'membership removal is explicit loss');
  registry.state.set('alice', session('alice', 'Alice', {
    clients: false, sites: [], duty: duty({ pendingRevocation: true }),
  }));
  assert.equal(isStaffEligible('alice'), false, 'revocation is explicit loss');
  registry.state.set('alice', session('alice', 'Alice', {
    clients: false, sites: [], duty: duty({ until: Date.now() - 1 }),
  }));
  assert.equal(isStaffEligible('alice'), false, 'expiry is explicit loss');
  registry.state.set('alice', session('alice', 'Alice', {
    clients: false, sites: [], duty: duty({ grants: ['reports'] }),
  }));
  assert.equal(isStaffEligible('alice'), false, 'missing support grant is explicit loss');
});

test('malformed registry responses preserve owners, consent, invitations, and host stops until explicit denial', async (t) => {
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const aliceSession = () => session('alice', 'Alice', {
    clients: false, sites: [], duty: duty(),
  });
  const registry = createRegistry({
    alice: aliceSession(),
    bob: session('bob', 'Bob', { clients: false, sites: [], duty: duty() }),
  });
  const originalMe = registry.me.bind(registry);
  let override;
  let hasOverride = false;
  registry.me = (memberArg) => {
    if (memberArg?.id === 'alice' && hasOverride) return override;
    return originalMe(memberArg);
  };
  const isStaffEligible = createSupportStaffCheck({
    registry, site: 'site-a', members: [alice, bob],
  });
  const store = openTicketStore({
    filename: ':memory:',
    site: 'site-a',
    members: [alice.id, bob.id],
    isStaffEligible,
  });
  t.after(() => store.close());
  const actor = { id: alice.id, site: 'site-a' };
  const created = store.customer({
    action: 'create', key: 'key-one', topic: 'apple', name: '', note: '', agentCode: '',
  }).ticket;
  const claimed = store.advisor(actor, {
    action: 'claim', id: created.id, version: created.version,
  }).ticket;
  assert.equal(claimed.ownerId, alice.id);
  const permissions = {
    allowViewScreen: true,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  };
  const issued = store.customer({
    action: 'issue', key: 'key-one', permissions,
  }).ticket;
  const active = store.advisor(actor, {
    action: 'start', id: created.id, version: issued.version,
  }).ticket;
  const invitation = store.advisor(actor, { action: 'invite' });

  const malformedResponses = [
    null,
    undefined,
    withoutField(aliceSession(), 'principal'),
    withoutField(aliceSession(), 'permissions'),
    withoutField(aliceSession(), 'scope'),
    { ...aliceSession(), scope: {} },
    { ...aliceSession(), duty: { ...duty(), pendingRevocation: 'no' } },
    (() => {
      const value = aliceSession();
      delete value.duty.until;
      return value;
    })(),
  ];

  for (const [index, response] of malformedResponses.entries()) {
    override = response;
    hasOverride = true;
    const status = store.customer({ action: 'status', key: 'key-one' }).ticket;
    assert.equal(status.state, 'active', `malformed[${index}] must not offboard`);
    assert.equal(status.ownerId, alice.id);
    assert.equal(status.consentState, 'granted');
    assert.equal(status.hostState, 'starting');
    assert.equal(status.version, active.version);
    assert.equal(status.permissions.allowViewScreen, true);
    assert.ok(!store.audit(created.id).some((row) => row.action === 'offboard'));
    assert.equal(
      store.hostIntent(created.id),
      null,
      'malformed eligibility must not initiate a stop for a starting session',
    );
    assert.throws(
      () => store.customer({
        action: 'create',
        key: `probe-${index}`,
        topic: 'apple',
        name: '',
        note: '',
        agentCode: invitation.agentCode,
      }),
      (error) => {
        assert.equal(error.status, 409, 'invitation must remain active while eligibility is unknown');
        return true;
      },
    );
    assert.equal(
      store.customer({ action: 'status', key: 'key-one' }).ticket.version,
      active.version,
      'unknown invitation check must not consume or delete the invitation',
    );
  }

  hasOverride = false;
  const restored = store.customer({ action: 'status', key: 'key-one' }).ticket;
  assert.equal(restored.state, 'active');
  assert.equal(restored.ownerId, alice.id);
  assert.equal(restored.consentState, 'granted');
  assert.equal(restored.version, active.version);

  // An explicit denial after transient malformed responses is authoritative.
  registry.state.set('alice', session('alice', 'Alice', {
    clients: false, sites: [], duty: duty({ pendingRevocation: true }),
  }));
  const offboarded = store.customer({ action: 'status', key: 'key-one' }).ticket;
  assert.equal(offboarded.state, 'waiting');
  assert.equal(offboarded.ownerId, null);
  assert.equal(offboarded.consentState, 'none');
  assert.equal(offboarded.hostState, 'stopping');
  assert.equal(offboarded.version, active.version + 1);
  assert.ok(store.audit(created.id).some((row) => row.action === 'offboard'));
  assert.throws(
    () => store.customer({
      action: 'create', key: 'after-offboard', topic: 'apple', name: '', note: '',
      agentCode: invitation.agentCode,
    }),
    (error) => {
      assert.equal(error.status, 400);
      assert.equal(error.code, 'invalid_request');
      return true;
    },
  );
});

test('list targets isolate per-candidate registry failures while handoff revalidates fresh and actors stay checked', async () => {
  const alice = member('alice', 'Alice');
  const bob = member('bob', 'Bob');
  const carol = member('carol', 'Carol');
  const dave = member('dave', 'Dave');
  const eve = member('eve', 'Eve');
  const frank = member('frank', 'Frank');
  const gina = member('gina', 'Gina');
  const members = [alice, bob, carol, dave, eve, frank, gina];
  const validDuty = id => session(id, id, { clients: false, sites: [], duty: duty() });
  const registry = createRegistry({
    alice: validDuty('alice'),
    bob: validDuty('bob'),
    carol: validDuty('carol'),
    dave: { ...validDuty('dave'), permissions: { organization: false } },
    eve: new Error('registry offline'),
    frank: session('frank', 'Frank', {
      clients: false, sites: [], duty: duty({ pendingRevocation: true }),
    }),
    gina: session('gina', 'Gina', {
      clients: false, sites: [], duty: duty({ sites: ['site-b'] }),
    }),
  });
  const { route, advisorCalls } = createFixture({
    registry,
    members,
    memberIds: new Set([alice.id, bob.id, carol.id]),
    tickets: [ticket('t1', 'waiting', '2027-01-02T00:00:01.000Z')],
  });

  const listed = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.payload.targets, [
    { id: 'bob', label: 'bob' },
    { id: 'carol', label: 'carol' },
  ]);

  const before = advisorCalls.length;
  const ok = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
  }));
  assert.equal(ok.status, 200);
  assert.equal(advisorCalls.length, before + 1);

  // Fresh reevaluation per handoff rejects a target that turned malformed or
  // denied after the previous list, without calling the store.
  for (const targetState of [
    { ...validDuty('bob'), scope: {} },
    session('bob', 'bob', {
      clients: false, sites: [], duty: duty({ pendingRevocation: true }),
    }),
    new Error('registry offline'),
  ]) {
    registry.state.set('bob', targetState);
    const rejected = await perform(route, makeRequest({
      actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
    }));
    assert.equal(rejected.status, 400);
    assert.equal(rejected.payload.error, 'invalid-ticket');
  }
  assert.equal(advisorCalls.length, before + 1);
  registry.state.set('bob', validDuty('bob'));
  const fresh = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'handoff', id: 't1', to: 'bob' },
  }));
  assert.equal(fresh.status, 200);
  assert.equal(advisorCalls.length, before + 2);

  // Actor revalidation still fails closed for a malformed actor response.
  const calls = advisorCalls.length;
  registry.state.set('alice', { ...validDuty('alice'), scope: {} });
  const denied = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(denied.status, 403);
  assert.equal(denied.payload.error, 'forbidden');
  assert.equal(advisorCalls.length, calls);
});

test('same-site approved legacy observer remains eligible while malformed observer fails closed', async () => {
  const alice = member('alice', 'Alice');
  const observer = member('observer', 'Site Observer');
  const lonely = member('lonely', 'Unapproved Observer');
  const members = [alice, observer, lonely];
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, sites: [], duty: duty() }),
    observer: session('observer', 'Site Observer', { clients: true }),
    lonely: session('lonely', 'Unapproved Observer', { clients: true }),
  };
  const registry = createRegistry(sessions);
  const { route } = createFixture({
    registry,
    members,
    memberIds: new Set([observer.id]),
    tickets: [ticket('t1', 'waiting', '2027-01-02T00:00:01.000Z')],
  });

  const observerList = await perform(route, makeRequest({
    actorMember: observer, body: { action: 'list' },
  }));
  assert.equal(observerList.status, 200);
  assert.deepEqual(observerList.payload.items.map(item => item.id), ['t1']);

  const lonelyList = await perform(route, makeRequest({
    actorMember: lonely, body: { action: 'list' },
  }));
  assert.equal(lonelyList.status, 403);

  const targets = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list' },
  }));
  assert.equal(targets.status, 200);
  assert.deepEqual(targets.payload.targets, [{ id: 'observer', label: 'Site Observer' }]);

  registry.state.set('observer', { ...sessions.observer, scope: {} });
  assert.equal((await perform(route, makeRequest({
    actorMember: observer, body: { action: 'list' },
  }))).status, 403);
  const afterMalformed = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list' },
  }));
  assert.equal(afterMalformed.status, 200);
  assert.deepEqual(afterMalformed.payload.targets, []);
});

test('SQLite handoff admits live dynamic delegates absent from static seeds and fails closed on eligibility loss', async (t) => {
  const alice = member('alice', 'Alice Support');
  const bob = member('bob', 'Bob Support');
  const root = member('root', 'Root Admin');
  const members = [alice, bob, root];
  const delegate = (overrides = {}) => session('bob', 'Bob Support', {
    clients: false, sites: [], duty: duty(), ...overrides,
  });
  const registry = createRegistry({
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
    bob: delegate(),
    root: session('root', 'Root Admin', { admin: true }),
  });
  // Static seed members omit both Bob (a duty delegate with base sites []) and
  // root (an admin). The live checker validating the full directory is
  // authoritative for handoff.
  const isStaffEligible = createSupportStaffCheck({
    registry, site: 'site-a', members, memberIds: new Set(),
  });
  let now = 0;
  const store = openTicketStore({
    filename: ':memory:',
    site: 'site-a',
    now: () => now,
    members: [alice.id],
    isStaffEligible,
  });
  t.after(() => store.close());
  const actor = { id: alice.id, site: 'site-a' };
  const createClaimed = (key) => {
    const created = store.customer({
      action: 'create', key, topic: 'apple', name: '', note: '', agentCode: '',
    }).ticket;
    return store.advisor(actor, {
      action: 'claim', id: created.id, version: created.version,
    }).ticket;
  };

  const { route } = createFixture({
    registry, store, members, memberIds: new Set(),
  });
  const listed = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'list' },
  }));
  assert.equal(listed.status, 200);
  assert.deepEqual(listed.payload.targets, [
    { id: bob.id, label: 'Bob Support' },
    { id: root.id, label: 'Root Admin' },
  ]);

  const dynamic = createClaimed('key-dynamic');
  const admitted = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'handoff', id: dynamic.id, version: dynamic.version, to: bob.id },
  }));
  assert.equal(admitted.status, 200);
  assert.equal(admitted.payload.ticket.ownerId, bob.id);
  assert.equal(admitted.payload.ticket.state, 'assigned');
  assert.ok(
    store.audit(dynamic.id).some((row) => row.action === 'handoff' && row.actor === alice.id),
  );

  const adminTicket = createClaimed('key-admin');
  const handedToAdmin = store.advisor(actor, {
    action: 'handoff', id: adminTicket.id, version: adminTicket.version, to: root.id,
  }).ticket;
  assert.equal(handedToAdmin.ownerId, root.id);
  assert.equal(handedToAdmin.state, 'assigned');

  const blocked = createClaimed('key-blocked');
  const expectDenied = (expectedStatus, pattern) => {
    assert.throws(
      () => store.advisor(actor, {
        action: 'handoff', id: blocked.id, version: blocked.version, to: bob.id,
      }),
      (error) => {
        assert.equal(error.status, expectedStatus);
        assert.match(error.message, pattern);
        return true;
      },
    );
    assert.equal(
      store.customer({ action: 'status', key: 'key-blocked' }).ticket.version,
      blocked.version,
    );
  };

  registry.state.delete(bob.id);
  expectDenied(404, /not an eligible staff member/);
  registry.state.set(bob.id, delegate());

  registry.state.set(bob.id, delegate({ duty: duty({ pendingRevocation: true }) }));
  expectDenied(404, /not an eligible staff member/);
  registry.state.set(bob.id, delegate());

  registry.state.set(bob.id, delegate({ duty: duty({ until: Date.now() - 1 }) }));
  expectDenied(404, /not an eligible staff member/);
  registry.state.set(bob.id, delegate());

  registry.state.set(bob.id, delegate({ duty: duty({ grants: ['reports'] }) }));
  expectDenied(404, /not an eligible staff member/);
  registry.state.set(bob.id, delegate());

  // Malformed and unavailable live answers are unknown, never eligibility.
  registry.state.set(bob.id, { ...delegate(), scope: {} });
  expectDenied(409, /eligibility is unavailable/);
  registry.state.set(bob.id, delegate());

  registry.state.set(bob.id, new Error('registry offline'));
  expectDenied(409, /eligibility is unavailable/);
  registry.state.set(bob.id, delegate());

  const recovered = store.advisor(actor, {
    action: 'handoff', id: blocked.id, version: blocked.version, to: bob.id,
  }).ticket;
  assert.equal(recovered.ownerId, bob.id);
  assert.equal(recovered.state, 'assigned');

  // Without the live checker the static seed list remains authoritative.
  const legacy = openTicketStore({
    filename: ':memory:', site: 'site-a', now: () => now, members: [alice.id],
  });
  t.after(() => legacy.close());
  const legacyCreated = legacy.customer({
    action: 'create', key: 'key-legacy', topic: 'apple', name: '', note: '', agentCode: '',
  }).ticket;
  const legacyClaimed = legacy.advisor(actor, {
    action: 'claim', id: legacyCreated.id, version: legacyCreated.version,
  }).ticket;
  assert.throws(
    () => legacy.advisor(actor, {
      action: 'handoff', id: legacyCreated.id, version: legacyClaimed.version, to: bob.id,
    }),
    (error) => {
      assert.equal(error.status, 404);
      assert.match(error.message, /not a configured site member/);
      return true;
    },
  );
  assert.equal(
    legacy.customer({ action: 'status', key: 'key-legacy' }).ticket.ownerId,
    alice.id,
  );
});

test('staff list exposes hostStartAvailable only from trusted store metadata and keeps a fixed shape', async () => {
  const alice = member('alice', 'Alice');
  const sessions = {
    alice: session('alice', 'Alice', { clients: false, duty: duty() }),
  };
  const expectedKeys = ['counts', 'hostStartAvailable', 'items', 'next', 'targets'];
  const { route } = createFixture({ sessions, members: [alice] });
  const missing = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(missing.status, 200);
  assert.deepEqual(Object.keys(missing.payload).sort(), expectedKeys.slice().sort());
  assert.equal(missing.payload.hostStartAvailable, false);
  for (const hidden of ['key', 'identity', 'meta']) {
    assert.equal(hidden in missing.payload, false);
  }

  const availableStore = {
    hostStartAvailable: true,
    customer() { return { ticket: {} }; },
    advisor() { return { items: [] }; },
  };
  const available = createFixture({ sessions, members: [alice], store: availableStore });
  const result = await perform(available.route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(result.status, 200);
  assert.deepEqual(Object.keys(result.payload).sort(), expectedKeys.slice().sort());
  assert.equal(result.payload.hostStartAvailable, true);

  const malformed = createFixture({
    sessions,
    members: [alice],
    store: { ...availableStore, hostStartAvailable: 'yes' },
  });
  const malformedResult = await perform(malformed.route, makeRequest({
    actorMember: alice, body: { action: 'list' },
  }));
  assert.equal(malformedResult.status, 200);
  assert.equal(malformedResult.payload.hostStartAvailable, false);
});

test('workflow-only SQLite staff routes reject start with host-unavailable while other actions continue', async (t) => {
  const alice = member('alice', 'Alice Support');
  const bob = member('bob', 'Bob Support');
  const sessions = {
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob Support', { clients: false, sites: [], duty: duty() }),
  };
  let now = 0;
  const store = openTicketStore({
    filename: ':memory:',
    site: 'site-a',
    now: () => now,
    members: [alice.id, bob.id],
    requireConsentVersion: true,
    workflowOnly: true,
  });
  t.after(() => store.close());
  const { route } = createFixture({
    sessions, members: [alice, bob], memberIds: new Set([alice.id, bob.id]), store,
  });
  const listed = await perform(route, makeRequest({ actorMember: alice, body: { action: 'list' } }));
  assert.equal(listed.status, 200);
  assert.equal(listed.payload.hostStartAvailable, false);
  assert.deepEqual(
    Object.keys(listed.payload).sort(),
    ['counts', 'hostStartAvailable', 'items', 'next', 'targets'].slice().sort(),
  );

  const created = store.customer({
    action: 'create', key: 'key-start', topic: 'apple', name: '', note: '', agentCode: '',
  }).ticket;
  const claimed = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'claim', id: created.id, version: created.version },
  }));
  assert.equal(claimed.status, 200);
  const permissions = {
    allowViewScreen: true,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  };
  const issued = store.customer({
    action: 'issue', key: 'key-start', version: claimed.payload.ticket.version,
    ownerId: alice.id, permissions,
  }).ticket;
  const auditBefore = store.audit(created.id);

  const nonOwner = await perform(route, makeRequest({
    actorMember: bob, body: { action: 'start', id: created.id, version: issued.version },
  }));
  assert.equal(nonOwner.status, 404);
  assert.deepEqual(nonOwner.payload, { error: 'not-found' });
  const stale = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'start', id: created.id, version: claimed.payload.ticket.version },
  }));
  assert.equal(stale.status, 409);
  assert.deepEqual(stale.payload, { error: 'conflict' });
  const start = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'start', id: created.id, version: issued.version },
  }));
  assert.equal(start.status, 503);
  assert.deepEqual(start.payload, { error: 'host-unavailable' });

  const after = store.customer({ action: 'status', key: 'key-start' }).ticket;
  assert.equal(after.state, 'assigned');
  assert.equal(after.ownerId, alice.id);
  assert.equal(after.version, issued.version);
  assert.equal(after.hostState, 'none');
  assert.equal(after.consentState, 'granted');
  assert.equal(after.code, issued.code);
  assert.deepEqual(store.audit(created.id), auditBefore);
  assert.equal(store.hostIntent(created.id), null);

  const handed = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'handoff', id: created.id, version: after.version, to: bob.id },
  }));
  assert.equal(handed.status, 200);
  assert.equal(handed.payload.ticket.state, 'assigned');
  assert.equal(handed.payload.ticket.ownerId, bob.id);

  const noViewTicket = store.customer({
    action: 'create', key: 'key-no-view', topic: 'apple', name: '', note: '', agentCode: '',
  }).ticket;
  const noViewClaimed = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'claim', id: noViewTicket.id, version: noViewTicket.version },
  }));
  assert.equal(noViewClaimed.status, 200);
  const noViewIssued = store.customer({
    action: 'issue', key: 'key-no-view', version: noViewClaimed.payload.ticket.version,
    ownerId: alice.id,
    permissions: {
      allowViewScreen: false, allowMouseKeyboard: false, allowFileClipboard: false, enablePrivacyScreen: false,
    },
  }).ticket;
  const noViewStart = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'start', id: noViewTicket.id, version: noViewIssued.version },
  }));
  assert.equal(noViewStart.status, 409);
  assert.deepEqual(noViewStart.payload, { error: 'conflict' });
  const revoked = store.customer({
    action: 'revoke', key: 'key-no-view', version: noViewIssued.version, ownerId: alice.id,
  }).ticket;
  assert.equal(revoked.state, 'assigned');
  assert.equal(revoked.consentState, 'revoked');
  const closed = await perform(route, makeRequest({
    actorMember: alice,
    body: { action: 'close', id: noViewTicket.id, version: revoked.version },
  }));
  assert.equal(closed.status, 200);
  assert.equal(closed.payload.ticket.state, 'closed');
  assert.equal(closed.payload.ticket.version, revoked.version + 1);
});

test('staff list forwards a canonical invitationId to the store for standard and filtered lists and rejects malformed ids', async () => {
  const alice = member('alice', 'Alice Support');
  const sessions = {
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
  };
  const tickets = [
    ticket('t1', 'waiting', '2027-01-02T00:00:02.000Z'),
    ticket('t2', 'active', '2027-01-02T00:00:01.000Z'),
  ];
  const invitationId = randomUUID();
  const { route, advisorCalls } = createFixture({
    sessions,
    members: [alice],
    tickets,
    handlers: {
      list: (actor, body) => ({
        items: tickets.filter(item => item.site === actor.site),
        ...(body.invitationId !== undefined
          ? { invitationActive: body.invitationId === invitationId }
          : {}),
      }),
    },
  });
  const list = extra => perform(route, makeRequest({
    actorMember: alice, body: { action: 'list', ...extra },
  }));

  const standard = await list({ invitationId });
  assert.equal(standard.status, 200);
  assert.equal(standard.payload.invitationActive, true);
  assert.deepEqual(standard.payload.items.map(item => item.id), ['t1', 't2']);
  assert.equal(advisorCalls.at(-1).body.action, 'list');
  assert.equal(
    advisorCalls.at(-1).body.invitationId === invitationId,
    true,
    'standard list forwards the canonical invitation id',
  );
  assert.equal(containsIdentifier(standard.payload, invitationId), false);
  assert.equal(Object.hasOwn(standard.payload, 'invitationId'), false);

  const filtered = await list({ state: 'active', invitationId });
  assert.equal(filtered.status, 200);
  assert.equal(filtered.payload.invitationActive, true);
  assert.deepEqual(filtered.payload.items.map(item => item.id), ['t2']);
  assert.equal(advisorCalls.at(-1).body.action, 'list');
  assert.equal(
    advisorCalls.at(-1).body.invitationId === invitationId,
    true,
    'filtered list forwards the canonical invitation id',
  );
  assert.equal(containsIdentifier(filtered.payload, invitationId), false);

  const omitted = await list({});
  assert.equal(omitted.status, 200);
  assert.equal(advisorCalls.at(-1).body.action, 'list');
  assert.equal(
    advisorCalls.at(-1).body.invitationId === undefined,
    true,
    'omitted list does not forward an invitation id',
  );
  assert.equal(Object.hasOwn(omitted.payload, 'invitationActive'), false);
  assert.deepEqual(
    Object.keys(omitted.payload).sort(),
    ['counts', 'hostStartAvailable', 'items', 'next', 'targets'].sort(),
  );

  const callsBefore = advisorCalls.length;
  const invalidIds = [
    123,
    null,
    true,
    [],
    {},
    '',
    'not-a-uuid',
    '550e8400-e29b-11d4-a716-446655440000',
    '550e8400-e29b-41d4-c716-446655440000',
    ` ${invitationId} `,
    invitationId.replace(/-/g, ''),
  ];
  for (const invalidId of invalidIds) {
    const result = await list({ invitationId: invalidId });
    assert.equal(result.status === 400, true, 'every invalid invitation id form is rejected');
    assert.equal(result.payload.error, 'invalid-ticket');
  }
  assert.equal(advisorCalls.length, callsBefore, 'invalid invitation ids are rejected before the store');
});

test('SQLite route invitation verification is active only for the issuer until consumption and never leaks identifiers', async (t) => {
  const alice = member('alice', 'Alice Support');
  const bob = member('bob', 'Bob Support');
  const sessions = {
    alice: session('alice', 'Alice Support', { clients: false, sites: [], duty: duty() }),
    bob: session('bob', 'Bob Support', { clients: false, sites: [], duty: duty() }),
  };
  const now = 1_800_000_000_000;
  const store = openTicketStore({
    filename: ':memory:',
    site: 'site-a',
    now: () => now,
    members: [alice.id, bob.id],
  });
  t.after(() => store.close());
  const { route } = createFixture({
    sessions,
    members: [alice, bob],
    memberIds: new Set([alice.id, bob.id]),
    store,
  });
  const list = (actor, extra = {}) => perform(route, makeRequest({
    actorMember: actor, body: { action: 'list', ...extra },
  }));

  const invite = await perform(route, makeRequest({
    actorMember: alice, body: { action: 'invite' },
  }));
  assert.equal(invite.status, 200);
  assert.deepEqual(
    Object.keys(invite.payload).sort(),
    ['agentCode', 'expiresAt', 'invitationId'].sort(),
  );
  const { invitationId, agentCode } = invite.payload;
  assert.equal(UUID_V4_RE.test(invitationId), true, 'invitation id is a canonical UUID v4');
  assert.equal(/^\d{6}$/.test(agentCode), true, 'invitation code has six digits');
  assert.equal(invitationId !== agentCode, true, 'invitation id differs from invitation code');
  assert.equal(typeof invite.payload.expiresAt, 'number');

  const baseline = await list(alice);
  assert.equal(baseline.status, 200);
  assert.equal(Object.hasOwn(baseline.payload, 'invitationActive'), false);
  assert.deepEqual(
    Object.keys(baseline.payload).sort(),
    ['counts', 'hostStartAvailable', 'items', 'next', 'targets'].sort(),
  );
  assert.equal(containsIdentifier(baseline.payload, invitationId), false);
  assert.equal(containsIdentifier(baseline.payload, agentCode, { skipUuids: true }), false);

  const active = await list(alice, { invitationId });
  assert.equal(active.status, 200);
  assert.equal(active.payload.invitationActive, true);
  assert.equal(Object.hasOwn(active.payload, 'invitationId'), false);
  assert.equal(containsIdentifier(active.payload, invitationId), false);
  assert.equal(containsIdentifier(active.payload, agentCode, { skipUuids: true }), false);
  assert.equal((await list(alice, { invitationId })).payload.invitationActive, true);

  const activeFiltered = await list(alice, { invitationId, state: 'waiting' });
  assert.equal(activeFiltered.status, 200);
  assert.equal(activeFiltered.payload.invitationActive, true);
  assert.equal(containsIdentifier(activeFiltered.payload, invitationId), false);
  assert.equal(containsIdentifier(activeFiltered.payload, agentCode, { skipUuids: true }), false);

  const bobActive = await list(bob, { invitationId });
  assert.equal(bobActive.status, 200);
  assert.equal(bobActive.payload.invitationActive, false);
  assert.equal(containsIdentifier(bobActive.payload, invitationId), false);
  assert.equal(containsIdentifier(bobActive.payload, agentCode, { skipUuids: true }), false);

  const missing = await list(alice, { invitationId: randomUUID() });
  assert.equal(missing.status, 200);
  assert.equal(missing.payload.invitationActive, false);

  const key = 'key-invited';
  const created = await perform(route, makeRequest({
    url: PUBLIC_TICKET,
    body: { action: 'create', key, topic: 'apple', name: '', note: '', agentCode },
  }), PUBLIC_TICKET);
  assert.equal(created.status, 200);
  assert.equal(created.payload.ticket.state, 'assigned');
  assert.equal(created.payload.ticket.ownerId, alice.id);
  assert.deepEqual(created.payload.ticket.permissions, {
    allowViewScreen: false,
    allowMouseKeyboard: false,
    allowFileClipboard: false,
    enablePrivacyScreen: false,
  });

  const plainAfterConsume = await list(alice);
  assert.equal(plainAfterConsume.status, 200);
  assert.equal(Object.hasOwn(plainAfterConsume.payload, 'invitationActive'), false);
  assert.ok(plainAfterConsume.payload.items.some(item => item.id === created.payload.ticket.id));

  for (const extra of [{ invitationId }, { invitationId, state: 'assigned' }]) {
    const consumed = await list(alice, extra);
    assert.equal(consumed.status, 200);
    assert.equal(consumed.payload.invitationActive, false);
    assert.ok(consumed.payload.items.some(item => item.id === created.payload.ticket.id));
    assert.equal(Object.hasOwn(consumed.payload, 'invitationId'), false);
    assert.equal(containsIdentifier(consumed.payload, invitationId), false);
    assert.equal(containsIdentifier(consumed.payload, agentCode, { skipUuids: true }), false);
    for (const item of consumed.payload.items) {
      assert.equal(Object.hasOwn(item, 'invitationId'), false);
      assert.equal(Object.hasOwn(item, 'agentCode'), false);
      assert.equal(Object.hasOwn(item, 'invitationActive'), false);
    }
  }

  const bobAfter = await list(bob, { invitationId });
  assert.equal(bobAfter.status, 200);
  assert.equal(bobAfter.payload.invitationActive, false);
  const baselineAfter = await list(alice);
  assert.equal(Object.hasOwn(baselineAfter.payload, 'invitationActive'), false);
  const afterPlain = await list(alice, { invitationId });
  assert.equal(afterPlain.status, 200);
  assert.equal(afterPlain.payload.invitationActive, false);
});
