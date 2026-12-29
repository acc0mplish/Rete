import assert from 'node:assert/strict';
import test from 'node:test';
import { enrollmentHoldFixture } from './tests/enrollment-hold-fixture.mjs';

const api = '/api/management';
const hold = api + '/enrollment-hold';
const history = hold + '/history';

async function review(browser) {
  const session = await browser(api + '/me');
  assert.equal(session.status, 200);
  const { scopeRevision: scope } = session.body;
  assert.match(scope, /^[0-9a-f]{64}$/);
  assert.equal(session.sessionRevision?.length, 1);
  const [revision] = session.sessionRevision;
  assert.match(revision, /^[0-9a-f]{32}$/);
  return { scope, revision };
}

function command(fixture, { scope, revision: session }, state, action) {
  return {
    scope, session, method: 'POST', headers: ['Origin', fixture.origin],
    body: JSON.stringify({ action, revision: state.body.revision }),
  };
}

function expectError(response, status, code, message) {
  assert.deepEqual(response, { status, body: { code } }, message);
}

test('HTTPS hold writes require one valid revision from the current login', async t => {
  const fixture = await enrollmentHoldFixture(t);
  const { browser } = fixture;
  const previous = await review(browser);
  const { scope } = previous;
  const initial = await browser(hold, { scope });
  assert.equal(initial.status, 200);
  assert.equal(initial.body.paused, false);
  assert.equal(initial.body.sequence, 0);
  const pause = command(fixture, previous, initial, 'pause');

  for (const [label, session] of [
    ['missing', null],
    ['empty', ''],
    ['short', previous.revision.slice(1)],
    ['non-hex', 'g'.repeat(32)],
    ['uppercase hex', 'A'.repeat(32)],
    ['duplicate fields', [previous.revision, previous.revision]],
    ['comma-separated values', previous.revision + ', ' + previous.revision],
  ]) {
    expectError(await browser(hold, { ...pause, session }), 400, 'invalid-query', label);
  }

  fixture.rotateSession();
  const current = await review(browser);
  assert.equal(current.scope, scope);
  assert.notEqual(current.revision, previous.revision);
  expectError(await browser(hold, {
    ...pause, sendBody: request => request.flushHeaders(),
  }), 409, 'stale-session', 'old login rejected before reading the body');
  assert.deepEqual(await browser(hold, { scope }), initial);
  assert.deepEqual(await browser(history, { scope }), {
    status: 200, body: { scopeRevision: scope, sequence: 0, events: [] },
  });

  const paused = await browser(hold, command(fixture, current, initial, 'pause'));
  assert.equal(paused.status, 200);
  assert.equal(paused.body.paused, true);
  assert.equal(paused.body.sequence, 1);
  const resumed = await browser(hold, command(fixture, current, paused, 'resume'));
  assert.equal(resumed.status, 200);
  assert.equal(resumed.body.paused, false);
  assert.equal(resumed.body.sequence, 2);
  assert.deepEqual(await browser(history, { scope }), {
    status: 200,
    body: {
      scopeRevision: scope,
      sequence: 2,
      events: [
        { sequence: 2, action: 'resume', changedAt: resumed.body.changedAt, approved: 0, proofs: 0, codes: 0 },
        { sequence: 1, action: 'pause', changedAt: paused.body.changedAt, approved: 0, proofs: 0, codes: 0 },
      ],
    },
  });
});

test('HTTPS hold rejects a login changed while the request body is being read', async t => {
  const fixture = await enrollmentHoldFixture(t);
  const { browser } = fixture;
  const previous = await review(browser);
  const { scope } = previous;
  const initial = await browser(hold, { scope });
  assert.equal(initial.status, 200);
  const baselineHistory = await browser(history, { scope });
  assert.equal(baselineHistory.status, 200);
  const pause = command(fixture, previous, initial, 'pause');
  let clientRequest;
  let firstChunk;
  fixture.onSessionCheck = serverRequest => {
    if (serverRequest.method !== 'POST' || serverRequest.url !== hold) return;
    fixture.onSessionCheck = undefined;
    serverRequest.once('data', chunk => {
      firstChunk = chunk.toString();
      fixture.rotateSession();
      clientRequest.end(pause.body.slice(1));
    });
  };

  const response = await browser(hold, {
    ...pause,
    sendBody(request) {
      clientRequest = request;
      request.write(pause.body.slice(0, 1));
    },
  });
  assert.equal(firstChunk, '{');
  expectError(response, 409, 'stale-session');
  const current = await review(browser);
  assert.equal(current.scope, scope);
  assert.notEqual(current.revision, previous.revision);
  assert.deepEqual(await browser(hold, { scope }), initial);
  assert.deepEqual(await browser(history, { scope }), baselineHistory);
});
