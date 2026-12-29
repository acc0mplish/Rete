import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import test from 'node:test';
import { BODY_LIMIT, RequestError, rejectRequest, target } from './server/http.mjs';
import { relayNoticesRoute } from './server/relay-notices-route.mjs';

const endpoint = '/api/management/relay-notices';
const origin = 'https://management.example.test';
const acknowledgement = { pool: 7, revision: 'a'.repeat(64) };
const validBody = JSON.stringify(acknowledgement);
const initialMember = { id: 'initial' };
const refreshedMember = { id: 'refreshed' };

function request({ method = 'POST', query = '', body = method === 'POST' ? validBody : '',
  origins = [origin], types = ['application/json'], framing, onRead } = {}) {
  const bytes = Buffer.from(body);
  const req = Readable.from((function* () {
    onRead?.();
    yield bytes;
  })());
  const length = { 'content-length': [String(bytes.length)] };
  const headersDistinct = { ...(framing ?? length) };
  if (origins.length) headersDistinct.origin = origins;
  if (types.length) headersDistinct['content-type'] = types;
  return Object.assign(req, {
    method, url: endpoint + query, headersDistinct,
    headers: Object.fromEntries(Object.entries(headersDistinct).map(([name, values]) => [name, values[0]])),
  });
}

async function dispatch(req, {
  authorize = () => initialMember, result,
  registry = { relayNotices: unexpectedCall, ackRelayNotice: unexpectedCall },
} = {}) {
  const response = { headers: {} };
  const res = {
    setHeader(name, value) { response.headers[name] = value; },
    writeHead(status, headers) {
      response.status = status;
      Object.assign(response.headers, headers);
    },
    end(body) {
      assert.equal(response.headers['Content-Length'], Buffer.byteLength(body));
      response.body = JSON.parse(body);
    },
  };
  const { path, params } = target(req);
  try {
    await relayNoticesRoute(registry, authorize, req, res, path, params, origin);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    rejectRequest(res, error.status, error.code);
  } finally {
    req.destroy();
  }
  assert.equal(response.headers['Content-Type'], 'application/json');
  if (result !== undefined) assert.deepEqual(response.body, result);
  return response;
}

function unexpectedCall() {
  assert.fail('Unexpected registry call');
}

async function assertRejected(req, status, code, options) {
  const response = await dispatch(req, options);
  assert.equal(response.status, status);
  assert.equal(response.headers.Connection, 'close');
  assert.deepEqual(response.body, { code });
}

test('relay notice POST requires exactly one matching Origin before reading the body', async () => {
  for (const origins of [[], ['https://other.example.test'], [origin, origin]]) {
    await assertRejected(request({ origins, onRead: () => assert.fail('Unexpected body read') }), 403, 'forbidden');
  }
});

test('relay notice rejects POST query strings, bare GET query delimiters and GET bodies', async () => {
  for (const options of [
    { query: '?' }, { query: '?pool=7' }, { method: 'GET', query: '?' },
    { method: 'GET', body: '{}' }, { method: 'GET', framing: { 'transfer-encoding': ['chunked'] } },
  ]) {
    await assertRejected(request({ ...options, onRead: () => assert.fail('Unexpected body read') }), 400, 'invalid-query');
  }
});

test('relay notice POST rejects missing, unsupported and duplicate content types', async () => {
  for (const types of [[], ['text/plain'], ['application/json', 'application/json']]) {
    await assertRejected(request({ types }), 415, 'unsupported-media-type');
  }
});

test('relay notice POST rejects malformed, invalid and oversized acknowledgement bodies', async () => {
  for (const options of [
    { body: '' }, { body: '{' }, { body: Buffer.from([0xff]) },
    { body: JSON.stringify({ pool: 0, revision: acknowledgement.revision }) },
    { body: JSON.stringify({ pool: 7, revision: 'A'.repeat(64) }) },
    { body: validBody.replace('{', '{"pool":7,') },
    { body: validBody.replace('}', ',"extra":true}') },
    { body: ' '.repeat(BODY_LIMIT + 1) },
    { body: ' '.repeat(BODY_LIMIT + 1), framing: { 'transfer-encoding': ['chunked'] } },
  ]) {
    await assertRejected(request(options), 400, 'invalid-query');
  }
});

test('relay notice POST reauthorizes after reading even when the body is invalid', async () => {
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

test('relay notice GET forwards list and detail queries and returns the registry result', async () => {
  const detail = { pool: '7', revision: acknowledgement.revision, offset: '20' };
  for (const params of [{}, detail]) {
    const query = params === detail ? `?${new URLSearchParams(detail)}` : '';
    const result = { items: [] };
    const response = await dispatch(request({ method: 'GET', query, origins: [] }), {
      result,
      registry: {
        relayNotices(member, actualParams) {
          assert.equal(member, initialMember);
          assert.deepEqual([...actualParams], Object.entries(params));
          return result;
        },
        ackRelayNotice: unexpectedCall,
      },
    });
    assert.equal(response.status, 200);
  }
});

test('relay notice POST acknowledges the parsed body with the refreshed member', async () => {
  const result = { pool: 7, unread: 0 };
  const events = [];
  const req = request({ types: ['application/json; charset=utf-8'], onRead() { events.push('read'); } });
  const response = await dispatch(req, {
    result,
    authorize() {
      events.push('authorize');
      return events.length === 1 ? initialMember : refreshedMember;
    },
    registry: {
      relayNotices: unexpectedCall,
      ackRelayNotice(member, body) {
        events.push('acknowledge');
        assert.equal(member, refreshedMember);
        assert.deepEqual(body, acknowledgement);
        return result;
      },
    },
  });
  assert.equal(response.status, 200);
  assert.deepEqual(events, ['authorize', 'read', 'authorize', 'acknowledge']);
});
