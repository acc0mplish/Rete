import assert from 'node:assert/strict';
import test from 'node:test';
import { enrollmentHoldFixture } from './tests/enrollment-hold-fixture.mjs';

const api = '/api/management';
const endpoint = api + '/enrollment-hold';
const hex = /^[0-9a-f]{64}$/;

function expectError(response, status, code, message) {
  assert.deepEqual(response, { status, body: { code } }, message);
}

function expectState(response, scopeRevision, sequence) {
  assert.equal(response.status, 200, `enrollment hold state at sequence ${sequence}: ${JSON.stringify(response.body)}`);
  const { revision, changedAt } = response.body;
  assert.match(revision, hex);
  if (sequence !== 0) assert.equal(changedAt, new Date(changedAt).toISOString());
  assert.deepEqual(response.body, {
    scopeRevision, revision, paused: sequence % 2 === 1, sequence,
    approved: 0, proofs: 0, codes: 0, changedAt: sequence === 0 ? null : changedAt,
  });
  return response.body;
}

test('enrollment hold enforces the browser contract and supports pause and resume over HTTPS', async t => {
  const fixture = await enrollmentHoldFixture(t);
  const { browser, authorization } = fixture;

  async function scopeFor(role) {
    const session = await browser(api + '/me', { role });
    assert.equal(session.status, 200);
    assert.match(session.body.scopeRevision, hex);
    return session.body.scopeRevision;
  }

  const scope = await scopeFor('admin');
  const initial = expectState(await browser(endpoint, { scope }), scope, 0);
  const pause = JSON.stringify({ action: 'pause', revision: initial.revision });
  const write = { scope, method: 'POST', body: pause, headers: ['Origin', fixture.origin] };
  const viewerScope = await scopeFor('viewer');

  for (const options of [{ scope }, write]) {
    expectError(await browser(endpoint, { ...options, role: null }), 401, 'unauthenticated', 'missing session');
    expectError(await browser(endpoint, { ...options, role: 'viewer', scope: viewerScope }),
      403, 'forbidden', 'viewer with current scope');
    expectError(await browser(endpoint, { ...options, scope: undefined }), 403, 'forbidden', 'missing scope');
    expectError(await browser(endpoint, { ...options, scope: [scope, scope] }),
      403, 'forbidden', 'duplicate scope');
    const headers = [...(options.headers ?? []), 'Authorization', authorization];
    for (const role of [null, 'admin']) {
      expectError(await browser(endpoint, { ...options, role, headers }),
        401, 'unauthenticated', 'service bearer');
    }
    for (const query of ['?', '?extra=1']) {
      expectError(await browser(endpoint + query, options), 400, 'invalid-query', query);
    }
  }
  expectError(await browser(endpoint, { scope, body: '{}' }), 400, 'invalid-query', 'GET body');
  for (const method of ['PUT', 'PATCH', 'DELETE']) {
    expectError(await browser(endpoint, { scope, method }), 404, 'not-found', method);
  }
  for (const headers of [[], ['Origin', 'https://other.example.test'],
    ['Origin', fixture.origin, 'Origin', fixture.origin]]) {
    expectError(await browser(endpoint, { ...write, headers }), 403, 'forbidden', 'invalid Origin');
  }
  for (const duplicate of ['"action":"pause",', '"acti\\u006fn":"pause",']) {
    const body = pause.replace('{', '{' + duplicate);
    expectError(await browser(endpoint, { ...write, body }), 400, 'invalid-query', 'duplicate JSON key');
  }
  assert.deepEqual(expectState(await browser(endpoint, { scope }), scope, 0), initial);

  const paused = expectState(await browser(endpoint, write), scope, 1);
  assert.notEqual(paused.revision, initial.revision);
  assert.deepEqual(expectState(await browser(endpoint, { scope }), scope, 1), paused);
  const resume = revision => JSON.stringify({ action: 'resume', revision });
  expectError(await browser(endpoint, { ...write, body: resume(initial.revision) }),
    409, 'stale-review', 'resume with pre-pause revision');
  expectError(await browser(endpoint, { ...write, body: JSON.stringify({ action: 'pause', revision: paused.revision }) }),
    409, 'stale-review', 'pause again with current revision');
  assert.deepEqual(expectState(await browser(endpoint, { scope }), scope, 1), paused);
  const resumed = expectState(await browser(endpoint, { ...write, body: resume(paused.revision) }), scope, 2);
  assert.notEqual(resumed.revision, initial.revision);
  assert.notEqual(resumed.revision, paused.revision);
  assert.deepEqual(expectState(await browser(endpoint, { scope }), scope, 2), resumed);

  await fixture.start('replacement-admin');
  const currentScope = await scopeFor('admin');
  assert.notEqual(currentScope, scope);
  expectError(await browser(endpoint, { scope }), 403, 'forbidden', 'previous admin scope on GET');
  expectError(await browser(endpoint, { ...write, headers: ['Origin', fixture.origin] }),
    403, 'forbidden', 'previous admin scope on POST');
  const current = expectState(await browser(endpoint, { scope: currentScope }), currentScope, 2);
  assert.equal(current.changedAt, resumed.changedAt);
  expectError(await browser(endpoint, {
    ...write, scope: currentScope, body: JSON.stringify({ action: 'pause', revision: resumed.revision }),
    headers: ['Origin', fixture.origin],
  }), 409, 'stale-review', 'current scope with revision from previous admin configuration');
});
