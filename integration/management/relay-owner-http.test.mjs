import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { BODY_LIMIT, RequestError, rejectRequest, target } from './server/http.mjs';
import { relayOwnersRoute } from './server/relay-owners-route.mjs';

const endpoint = '/api/management/relay-owners';
const origin = 'https://management.example.test';
const revision = 'a'.repeat(64);
const assignmentRevision = 'b'.repeat(64);
const assignment = { pool: 7, revision, assignmentRevision, ownerId: 'owner-A_1' };
const validBody = JSON.stringify(assignment);
const initialMember = { id: 'initial' }, refreshedMember = { id: 'refreshed' };
const serviceBearer = `Bearer ${'a'.repeat(64)}`;
const result = { scopeRevision: 'c'.repeat(64), pool: 7, revision, assignmentRevision, affected: 1, unassigned: 1, orphaned: 0, owners: [] };

function request({ method = 'POST', query = '', body = method === 'POST' ? validBody : '',
  origins = [origin], types = method === 'POST' ? ['application/json'] : [], framing,
  authorization, onRead } = {}) {
  const bytes = Buffer.from(body);
  const req = Readable.from((function* () { onRead?.(); yield bytes; })());
  const headersDistinct = { ...(framing ?? { 'content-length': [String(bytes.length)] }) };
  if (origins.length) headersDistinct.origin = origins;
  if (types.length) headersDistinct['content-type'] = types;
  if (authorization !== undefined) headersDistinct.authorization = [authorization];
  return Object.assign(req, {
    method, url: endpoint + query, headersDistinct,
    headers: Object.fromEntries(Object.entries(headersDistinct).map(([name, values]) => [name, values[0]])),
  });
}

async function dispatch(req, { authorize = () => initialMember,
  registry = { relayOwners: unexpectedCall, assignRelayOwner: unexpectedCall } } = {}) {
  const response = { headers: {} };
  const res = {
    setHeader(name, value) { response.headers[name] = value; },
    writeHead(status, headers) { response.status = status; Object.assign(response.headers, headers); },
    end(body) {
      assert.equal(response.headers['Content-Length'], Buffer.byteLength(body));
      response.body = JSON.parse(body);
    },
  };
  const { path, params } = target(req);
  try { await relayOwnersRoute(registry, authorize, req, res, path, params, origin); }
  catch (error) {
    if (!(error instanceof RequestError)) throw error;
    rejectRequest(res, error.status, error.code);
  } finally { req.destroy(); }
  assert.equal(response.headers['Content-Type'], 'application/json');
  return response;
}

function unexpectedCall() { assert.fail('Unexpected registry call'); }

async function assertRejected(req, status, code, options) {
  const response = await dispatch(req, options);
  assert.equal(response.status, status);
  assert.equal(response.headers.Connection, 'close');
  assert.deepEqual(response.body, { code });
}

test('relay owner routes reject service tokens before authorization', async () => {
  for (const method of ['GET', 'POST']) {
    const query = method === 'GET' ? `?pool=7&revision=${revision}` : '';
    await assertRejected(request({ method, query, authorization: serviceBearer,
      onRead: method === 'POST' ? () => assert.fail('Unexpected body read') : undefined }),
    401, 'unauthenticated', { authorize: unexpectedCall });
  }
});

test('relay owner routes allow only GET and POST', async () => {
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    await assertRejected(request({ method, onRead: () => assert.fail('Unexpected body read') }), 404, 'not-found');
  }
});

test('relay owner POST requires exactly one matching Origin before reading the body', async () => {
  for (const origins of [[], ['https://other.example.test'], [origin, origin]]) {
    await assertRejected(request({ origins, onRead: () => assert.fail('Unexpected body read') }), 403, 'forbidden');
  }
});

test('relay owner POST rejects any query string', async () => {
  for (const query of ['?', '?pool=7', `?revision=${revision}`, '?extra=1']) {
    await assertRejected(request({ query, onRead: () => assert.fail('Unexpected body read') }), 400, 'invalid-query');
  }
});

test('relay owner GET rejects bodies and non-exact pool and revision queries', async () => {
  for (const options of [
    { body: '{}' }, { framing: { 'transfer-encoding': ['chunked'] } }, {}, { query: '?' },
    { query: '?pool=7' }, { query: `?revision=${revision}` },
    { query: `?pool=7&pool=7&revision=${revision}` },
    { query: `?pool=7&revision=${revision}&revision=${revision}` },
    { query: `?pool=7&revision=${revision}&offset=20` },
  ]) {
    await assertRejected(request({ method: 'GET', origins: [], types: [], ...options,
      onRead: () => assert.fail('Unexpected body read') }), 400, 'invalid-query');
  }
});

test('relay owner POST rejects missing, unsupported and duplicate content types', async () => {
  for (const types of [[], ['text/plain'], ['application/json', 'application/json'],
    ['application/json', 'application/json; charset=utf-8'], ['application/json; charset=latin1']]) {
    await assertRejected(request({ types, onRead: () => assert.fail('Unexpected body read') }), 415, 'unsupported-media-type');
  }
});
function fields(changes = {}, omit = []) {
  const body = { ...assignment, ...changes };
  for (const key of omit) delete body[key];
  return JSON.stringify(body);
}

test('relay owner POST rejects malformed, duplicate, excess, invalid and oversized bodies', async () => {
  const invalid = [
    '', '{', '[]', 'null', Buffer.from([0xff]),
    validBody.replace('{', '{"pool":7,'), validBody.replace('}', ',"extra":true}'),
    fields({}, ['pool']), fields({}, ['revision']), fields({}, ['assignmentRevision']), fields({}, ['ownerId']),
    fields({ pool: 0 }), fields({ pool: 65536 }), fields({ pool: 1.5 }), fields({ pool: '7' }),
    fields({ revision: revision.toUpperCase() }), fields({ revision: revision.slice(1) }),
    fields({ revision: 'g'.repeat(64) }),
    fields({ assignmentRevision: assignmentRevision.toUpperCase() }),
    fields({ assignmentRevision: assignmentRevision.slice(1) }),
    fields({ ownerId: '' }), fields({ ownerId: 'a'.repeat(65) }),
    fields({ ownerId: 'owner/1' }), fields({ ownerId: 'owner 1' }), fields({ ownerId: 7 }),
  ].map(body => ({ body }));
  invalid.push({ body: ' '.repeat(BODY_LIMIT + 1) }, { body: ' '.repeat(BODY_LIMIT + 1), framing: { 'transfer-encoding': ['chunked'] } });
  for (const options of invalid) {
    await assertRejected(request(options), 400, 'invalid-query');
  }
});

test('relay owner POST reauthorizes after reading even when the body is invalid', async () => {
  for (const body of [validBody, '{']) {
    let revoked = false;
    let calls = 0;
    const req = request({ body, onRead() { revoked = true; } });
    await assertRejected(req, 403, 'forbidden', {
      authorize() {
        calls += 1;
        if (revoked) throw new RequestError(403, 'forbidden');
        return initialMember;
      },
    });
    assert.equal(calls, 2);
  }
});

test('relay owner routes propagate session failures before reading', async () => {
  for (const method of ['GET', 'POST']) {
    const query = method === 'GET' ? `?pool=7&revision=${revision}` : '';
    await assertRejected(request({ method, query, origins: method === 'POST' ? [origin] : [],
      onRead: () => assert.fail('Unexpected body read') }),
    403, 'forbidden', { authorize() { throw new RequestError(403, 'forbidden'); } });
  }
});

test('relay owner GET forwards the exact query and returns the registry result', async () => {
  for (const query of [`?pool=7&revision=${revision}`, `?revision=${revision}&pool=7`]) {
    const response = await dispatch(request({ method: 'GET', query, origins: [], types: [] }), {
      registry: {
        relayOwners(member, params) {
          assert.equal(member, initialMember);
          assert.deepEqual([...params], [...new URLSearchParams(query)]);
          return result;
        },
        assignRelayOwner: unexpectedCall,
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, result);
  }
});

test('relay owner POST assigns and clears with the refreshed member', async () => {
  for (const [ownerId, types] of [[assignment.ownerId, ['application/json; charset=utf-8']], [null, ['application/json']]]) {
    const expected = { ...assignment, ownerId };
    const events = [];
    const req = request({ body: JSON.stringify(expected), types, onRead() { events.push('read'); } });
    const response = await dispatch(req, {
      authorize() {
        events.push('authorize');
        return events.length === 1 ? initialMember : refreshedMember;
      },
      registry: {
        relayOwners: unexpectedCall,
        assignRelayOwner(member, body) {
          events.push('assign');
          assert.equal(member, refreshedMember);
          assert.deepEqual(body, expected);
          return result;
        },
      },
    });
    assert.equal(response.status, 200);
    assert.deepEqual(response.body, result);
    assert.deepEqual(events, ['authorize', 'read', 'authorize', 'assign']);
  }
});
