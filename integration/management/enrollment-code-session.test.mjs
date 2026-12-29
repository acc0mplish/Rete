import assert from 'node:assert/strict';
import { Readable } from 'node:stream';
import { test } from 'node:test';
import { enrollmentCodeRoutes } from './server/enrollment-code.mjs';
import { headers, rejectRequest, RequestError } from './server/http.mjs';

const path = '/api/management/enrollment-codes/asset';
const origin = 'https://console.localhost:9443';
const sessionHeader = 'x-rete-session-revision';
const sessionRevision = '0123456789abcdef'.repeat(2);
const previousRevision = 'f'.repeat(32);

async function expectRejection(revisions, auth, status, code) {
  const member = { id: 'admin' };
  let read = false;
  let issued = 0;
  const registry = {
    enrollmentCodesCurrent: () => true,
    issueEnrollmentCode() {
      issued++;
      return {};
    },
  };
  const routes = enrollmentCodeRoutes(registry, origin, {}, () => member, auth);
  const req = Object.assign(Readable.from((function* () {
    read = true;
    yield Buffer.from(JSON.stringify({
      revision: 'a'.repeat(64), verifiedAt: '2026-01-01T00:00:00.000Z',
    }));
  })()), {
    url: path, method: 'POST',
    headers: {
      origin, cookie: 'session=fixture', 'content-type': 'application/json',
      'x-rete-scope-revision': 'b'.repeat(64),
    },
  });
  req.headersDistinct = Object.fromEntries(Object.entries(req.headers).map(([name, value]) => [name, [value]]));
  if (revisions !== undefined) {
    req.headers[sessionHeader] = revisions.join(', ');
    req.headersDistinct[sessionHeader] = revisions;
  }
  const responseHeaders = {};
  const response = {};
  const res = {
    setHeader(name, value) { responseHeaders[name] = value; },
    writeHead(value) { response.status = value; },
    end(payload) { response.body = JSON.parse(payload); },
  };
  headers(res);
  try {
    await routes(path)(req, res);
  } catch (error) {
    if (!(error instanceof RequestError)) throw error;
    rejectRequest(res, error.status, error.code);
  }
  assert.equal(issued, 0);
  assert.equal(read, false);
  assert.deepEqual(response, { status, body: { code } });
  assert.equal(responseHeaders['Cache-Control'], 'no-store');
}

const auth = { sessionRevision: () => sessionRevision };

for (const [name, revisions] of [
  ['missing', undefined],
  ['duplicate', [sessionRevision, sessionRevision]],
  ['joined', [sessionRevision + ', ' + sessionRevision]],
  ['empty', ['']],
  ['uppercase', [sessionRevision.toUpperCase()]],
  ['non-hex', ['g' + sessionRevision.slice(1)]],
  ['short', [sessionRevision.slice(1)]],
  ['long', [sessionRevision + 'a']],
  ['trailing newline', [sessionRevision + '\n']],
]) {
  test(`issuance rejects a ${name} session revision before reading the body`, async () => {
    await expectRejection(revisions, auth, 400, 'invalid-query');
  });
}

test('issuance requires a current session even after administrator authorization', async () => {
  for (const missingAuth of [undefined, {}, { sessionRevision: () => null }]) {
    await expectRejection([sessionRevision], missingAuth, 401, 'unauthenticated');
  }
});

test('issuance rejects a previous session revision for the same administrator before reading the body', async () => {
  await expectRejection([previousRevision], auth, 409, 'stale-session');
});
