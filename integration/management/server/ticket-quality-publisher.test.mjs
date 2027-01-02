import test from 'node:test';
import assert from 'node:assert/strict';
import crypto from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createTicketQualityPublisher,
  readTicketQuality,
} from './ticket-quality.mjs';
import { openTicketStore } from './ticket-store.mjs';

const NOW = 1800000000000;
const ACTOR = { id: 'op-1', site: 'site-a' };
const OTHER_ACTOR = { id: 'op-2', site: 'site-a' };
const PERMISSIONS = {
  allowViewScreen: true,
  allowMouseKeyboard: false,
  allowFileClipboard: false,
  enablePrivacyScreen: false,
};

function publicSessionId({
  site = ACTOR.site,
  ownerId = ACTOR.id,
  ticketId = 't-1',
  version = 1,
  sessionId = 'session-1',
} = {}) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([
      'ticket-quality-v1',
      site,
      ownerId,
      ticketId,
      version,
      sessionId,
    ]))
    .digest('hex');
}

function withTempFile(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'ticket-quality-'));
  const file = path.join(dir, 'quality.json');
  const previous = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;
  t.after(() => {
    if (previous === undefined) delete process.env.RETE_SUPPORT_QUALITY_FILE;
    else process.env.RETE_SUPPORT_QUALITY_FILE = previous;
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file };
}

function createStore(items = []) {
  const store = {
    items,
    sessions: new Map(),
    throwOnList: false,
    throwOnConfirmed: false,
    confirmedCalls: [],
    advisor(actor, request) {
      if (request.action !== 'list') throw new Error('unexpected action');
      if (this.throwOnList) throw new Error('store unavailable');
      return { items: this.items };
    },
    confirmedSession(actor, ticketId, version) {
      this.confirmedCalls.push({ actor, ticketId, version });
      if (this.throwOnConfirmed) throw new Error('confirmed session unavailable');
      if (typeof this.sessionResolver === 'function') {
        return this.sessionResolver(actor, ticketId, version);
      }
      if (!actor || actor.site !== ACTOR.site) return null;
      const matches = this.items.filter((item) => (
        item &&
        item.id === ticketId &&
        item.state === 'active' &&
        item.ownerId === actor.id &&
        item.version === version
      ));
      if (matches.length !== 1) return null;
      return this.sessions.has(ticketId) ? this.sessions.get(ticketId) : 'session-1';
    },
  };
  return store;
}

function ticket(overrides = {}) {
  return {
    id: 't-1',
    state: 'active',
    ownerId: ACTOR.id,
    version: 1,
    permissions: { allowViewScreen: true },
    ...overrides,
  };
}

function entry(overrides = {}) {
  return {
    ticketId: 't-1',
    version: 1,
    ownerId: ACTOR.id,
    site: ACTOR.site,
    sessionId: 'session-1',
    observedAt: NOW - 1000,
    codec: 'h265',
    rttMs: 25,
    lossPermille: 10,
    fps: 30,
    width: 1920,
    height: 1080,
    target: { codec: 'h264', fps: 30 },
    ...overrides,
  };
}

function setupRealTicket(t, { connect = true } = {}) {
  const store = openTicketStore({
    filename: ':memory:',
    site: ACTOR.site,
    now: () => NOW,
  });
  t.after(() => store.close());

  const invitation = store.advisor(ACTOR, { action: 'invite' });
  let ticket = store.customer({
    action: 'create',
    key: 'publisher-key-1',
    topic: 'apple',
    name: 'Customer',
    note: '',
    agentCode: invitation.agentCode,
  }).ticket;
  ticket = store.customer({
    action: 'issue',
    key: 'publisher-key-1',
    version: ticket.version,
    ownerId: ACTOR.id,
    permissions: PERMISSIONS,
  }).ticket;
  ticket = store.advisor(ACTOR, {
    action: 'start',
    id: ticket.id,
    version: ticket.version,
  }).ticket;

  const intent = store.hostIntent(ticket.id);
  function confirmConnected(sessionIntent = intent) {
    store.confirmHost({
      id: sessionIntent.id,
      version: sessionIntent.version,
      ownerId: sessionIntent.ownerId,
      sessionId: sessionIntent.sessionId,
      outcome: 'connected',
      permissions: sessionIntent.permissions,
    });
  }
  if (connect) confirmConnected();
  return { store, ticket, intent, confirmConnected };
}

function read(store, actor, id, version) {
  return readTicketQuality(
    store,
    actor,
    { action: 'quality', id, version },
    () => NOW,
  );
}

function readFileJson(file) {
  return JSON.parse(fs.readFileSync(file, 'utf8'));
}

test('round-trips a published snapshot through the reader with a private file', (t) => {
  const { dir, file } = withTempFile(t);
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry()]), true);

  const stats = fs.statSync(file);
  assert.equal(stats.isFile(), true);
  assert.equal(stats.mode & 0o777, 0o600);
  assert.deepEqual(fs.readdirSync(dir), ['quality.json']);

  assert.deepEqual(read(store, ACTOR, 't-1', 1), {
    sample: {
      sessionId: publicSessionId(),
      observedAt: NOW - 1000,
      codec: 'h265',
      rttMs: 25,
      lossPermille: 10,
      fps: 30,
      width: 1920,
      height: 1080,
      target: { codec: 'h264', fps: 30 },
    },
  });
  assert.notEqual(read(store, ACTOR, 't-1', 1).sample.sessionId, 'session-1');
  assert.ok(!JSON.stringify(read(store, ACTOR, 't-1', 1)).includes('session-1'));
  assert.equal(readFileJson(file)[0].sessionId, 'session-1', 'private snapshot keeps the raw id');

  assert.equal(publisher.publish([entry({ target: null })]), true);
  assert.deepEqual(read(store, ACTOR, 't-1', 1).sample.target, null);
  assert.deepEqual(fs.readdirSync(dir), ['quality.json']);
});

test('each publish replaces the prior snapshot and empty publish closes it', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket(), ticket({ id: 't-2' })]);
  store.sessions.set('t-2', 'session-2');
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry()]), true);
  assert.deepEqual(read(store, ACTOR, 't-1', 1).sample.sessionId, publicSessionId());

  assert.equal(
    publisher.publish([entry({ ticketId: 't-2', sessionId: 'session-2' })]),
    true,
  );
  assert.equal(readFileJson(file).length, 1);
  assert.equal(readFileJson(file)[0].ticketId, 't-2');
  assert.deepEqual(read(store, ACTOR, 't-1', 1), { sample: null });
  assert.equal(
    read(store, ACTOR, 't-2', 1).sample.sessionId,
    publicSessionId({ ticketId: 't-2', sessionId: 'session-2' }),
  );
  assert.ok(!JSON.stringify(read(store, ACTOR, 't-2', 1)).includes('session-2'));

  assert.equal(publisher.publish([]), true);
  assert.deepEqual(readFileJson(file), []);
  assert.deepEqual(read(store, ACTOR, 't-2', 1), { sample: null });

  // Closing the session still clears the snapshot if the roster is unavailable.
  assert.equal(publisher.publish([entry()]), true);
  store.throwOnList = true;
  assert.equal(publisher.publish([]), true);
  assert.deepEqual(readFileJson(file), []);
});

test('handoff rejects the old owner/version and accepts the new assignment', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket()]);
  const oldPublisher = createTicketQualityPublisher(store, ACTOR, () => NOW);
  const newPublisher = createTicketQualityPublisher(store, OTHER_ACTOR, () => NOW);

  assert.equal(oldPublisher.publish([entry()]), true);

  // Ticket moves to the other actor at the next version.
  store.items = [ticket({ ownerId: OTHER_ACTOR.id, version: 2 })];

  // Old actor republishing its stale assignment is rejected and clears.
  assert.equal(oldPublisher.publish([entry()]), false);
  assert.deepEqual(readFileJson(file), []);
  assert.throws(() => read(store, ACTOR, 't-1', 1), (err) => err.status === 404);

  // New actor with the stale version is also rejected.
  assert.equal(
    newPublisher.publish([entry({ ownerId: OTHER_ACTOR.id, version: 2 })]),
    true,
  );
  assert.equal(
    newPublisher.publish([entry({ ownerId: OTHER_ACTOR.id, version: 1 })]),
    false,
  );
  assert.deepEqual(readFileJson(file), []);

  // New actor at the current version publishes and is readable by the reader.
  assert.equal(
    newPublisher.publish([
      entry({ ownerId: OTHER_ACTOR.id, version: 2, observedAt: NOW - 500 }),
    ]),
    true,
  );
  const finalSample = read(store, OTHER_ACTOR, 't-1', 2).sample;
  assert.equal(finalSample.observedAt, NOW - 500);
  assert.equal(
    finalSample.sessionId,
    publicSessionId({ ownerId: OTHER_ACTOR.id, version: 2, sessionId: 'session-1' }),
  );
  assert.ok(!JSON.stringify(finalSample).includes('session-1'));
  assert.deepEqual(fs.readdirSync(path.dirname(file)), ['quality.json']);
});

test('same-owner version handoff clears stale snapshots', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry()]), true);
  store.items = [ticket({ version: 2 })];

  assert.equal(publisher.publish([entry()]), false);
  assert.deepEqual(readFileJson(file), []);
  assert.equal(publisher.publish([entry({ version: 2 })]), true);
  assert.equal(
    read(store, ACTOR, 't-1', 2).sample.sessionId,
    publicSessionId({ version: 2, sessionId: 'session-1' }),
  );
  assert.ok(!JSON.stringify(read(store, ACTOR, 't-1', 2)).includes('session-1'));
});

test('invalid samples and stale assignments are rejected and clear the snapshot', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  const missingTarget = entry();
  delete missingTarget.target;

  const cases = [
    ['non-array null', null, () => {}],
    ['non-array object', { ticketId: 't-1' }, () => {}],
    ['missing key', missingTarget, () => {}],
    ['extra key', entry({ extra: true }), () => {}],
    ['unknown codec', entry({ codec: 'vp9' }), () => {}],
    ['loss out of range', entry({ lossPermille: 1001 }), () => {}],
    ['negative rtt', entry({ rttMs: -1 }), () => {}],
    ['future observation', entry({ observedAt: NOW + 1 }), () => {}],
    ['stale observation', entry({ observedAt: NOW - 15000 }), () => {}],
    ['wrong owner on entry', entry({ ownerId: OTHER_ACTOR.id }), () => {}],
    ['wrong site on entry', entry({ site: 'site-b' }), () => {}],
    ['version mismatch', entry({ version: 2 }), () => {}],
    ['invalid target shape', entry({ target: { codec: 'h264' } }), () => {}],
    ['inactive ticket', entry(), () => { store.items = [ticket({ state: 'closed' })]; }],
    ['owner changed', entry(), () => { store.items = [ticket({ ownerId: OTHER_ACTOR.id })]; }],
    ['view screen revoked', entry(), () => {
      store.items = [ticket({ permissions: { allowViewScreen: false } })];
    }],
    ['store unavailable', entry(), () => { store.throwOnList = true; }],
  ];

  for (const [name, sample, mutate] of cases) {
    store.items = [ticket()];
    store.throwOnList = false;
    assert.equal(publisher.publish([entry()]), true, `${name}: seed publish`);
    assert.equal(readFileJson(file).length, 1, `${name}: seeded snapshot`);

    mutate();
    assert.equal(publisher.publish(sample), false, `${name}: rejected`);
    assert.deepEqual(readFileJson(file), [], `${name}: cleared snapshot`);

    store.items = [ticket()];
    store.throwOnList = false;
    assert.deepEqual(read(store, ACTOR, 't-1', 1), { sample: null }, `${name}: reader sees none`);
  }
});

test('freshness window matches the reader boundaries', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry({ observedAt: NOW })]), true);
  assert.equal(read(store, ACTOR, 't-1', 1).sample.observedAt, NOW);

  assert.equal(publisher.publish([entry({ observedAt: NOW - 14999 })]), true);
  assert.equal(read(store, ACTOR, 't-1', 1).sample.observedAt, NOW - 14999);

  assert.equal(publisher.publish([entry({ observedAt: NOW - 15000 })]), false);
  assert.deepEqual(readFileJson(file), []);
});

test('duplicate ticket IDs are rejected and clear the snapshot', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket(), ticket({ id: 't-2' })]);
  store.sessions.set('t-2', 'session-2');
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry()]), true);
  assert.equal(
    publisher.publish([entry(), entry({ observedAt: NOW - 500 })]),
    false,
  );
  assert.deepEqual(readFileJson(file), []);

  // Multiple distinct tickets are accepted in one complete snapshot.
  assert.equal(
    publisher.publish([
      entry(),
      entry({ ticketId: 't-2', sessionId: 'session-2' }),
    ]),
    true,
  );
  assert.equal(readFileJson(file).length, 2);
  assert.equal(read(store, ACTOR, 't-1', 1).sample.sessionId, publicSessionId());
  assert.equal(
    read(store, ACTOR, 't-2', 1).sample.sessionId,
    publicSessionId({ ticketId: 't-2', sessionId: 'session-2' }),
  );
});

test('refuses publish when confirmed session proof is missing, malformed, or mismatched', (t) => {
  const { file } = withTempFile(t);
  const cases = [
    ['missing method', (store) => { delete store.confirmedSession; }],
    ['throwing proof', (store) => { store.throwOnConfirmed = true; }],
    ['null proof', (store) => { store.sessionResolver = () => null; }],
    ['empty scope', (store) => { store.sessionResolver = () => ''; }],
    ['non-string scope', (store) => { store.sessionResolver = () => 42; }],
    ['object proof', (store) => {
      store.sessionResolver = () => ({ sessionId: 'session-1' });
    }],
    ['too long scope', (store) => { store.sessionResolver = () => 'x'.repeat(1025); }],
    ['mismatched session', (store) => { store.sessionResolver = () => 'session-other'; }],
    ['out-of-scope version', (store) => {
      store.sessionResolver = (actor, ticketId, version) => (
        version === 2 ? 'session-1' : null
      );
    }],
  ];

  for (const [name, mutate] of cases) {
    const store = createStore([ticket()]);
    const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);
    assert.equal(publisher.publish([entry()]), true, `${name}: seed publish`);
    mutate(store);
    assert.equal(publisher.publish([entry()]), false, `${name}: rejected`);
    assert.deepEqual(readFileJson(file), [], `${name}: cleared snapshot`);
  }
});

test('empty publish still clears the snapshot without session proof', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);
  assert.equal(publisher.publish([entry()]), true);

  delete store.confirmedSession;
  store.throwOnList = true;
  assert.equal(publisher.publish([]), true);
  assert.deepEqual(readFileJson(file), []);
});

test('rejects stale or superseded sessions and never exposes their raw id', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry({ sessionId: 'session-old' })]), false);
  assert.deepEqual(readFileJson(file), []);

  store.sessionResolver = () => 'session-new';
  assert.equal(publisher.publish([entry({ sessionId: 'session-old' })]), false);
  assert.deepEqual(readFileJson(file), []);
  assert.equal(publisher.publish([entry({ sessionId: 'session-new' })]), true);
  assert.equal(readFileJson(file)[0].sessionId, 'session-new');

  const sample = read(store, ACTOR, 't-1', 1).sample;
  assert.equal(
    sample.sessionId,
    publicSessionId({ sessionId: 'session-new' }),
  );
  assert.notEqual(sample.sessionId, 'session-new');
  assert.ok(!JSON.stringify(sample).includes('session-new'));
  assert.ok(!JSON.stringify(sample).includes('session-old'));
});

test('publishes real store confirmed host sessions and refuses unconfirmed or stale ones', (t) => {
  const { file } = withTempFile(t);
  const real = setupRealTicket(t, { connect: false });
  const publisher = createTicketQualityPublisher(real.store, ACTOR, () => NOW);

  const firstEntry = entry({
    ticketId: real.intent.id,
    version: real.intent.version,
    ownerId: ACTOR.id,
    site: ACTOR.site,
    sessionId: real.intent.sessionId,
    observedAt: NOW,
  });

  // The ticket is active but the trusted host has not confirmed connection yet.
  assert.equal(publisher.publish([firstEntry]), false);
  assert.deepEqual(readFileJson(file), []);

  real.confirmConnected();
  assert.equal(publisher.publish([firstEntry]), true);
  assert.equal(readFileJson(file)[0].sessionId, real.intent.sessionId);

  const firstSample = read(
    real.store,
    ACTOR,
    real.intent.id,
    real.intent.version,
  ).sample;
  assert.equal(
    firstSample.sessionId,
    publicSessionId({
      ticketId: real.intent.id,
      ownerId: ACTOR.id,
      version: real.intent.version,
      sessionId: real.intent.sessionId,
    }),
  );
  assert.notEqual(firstSample.sessionId, real.intent.sessionId);
  assert.ok(!JSON.stringify(firstSample).includes(real.intent.sessionId));

  // Stop the old trusted session and start a new one on the same ticket.
  real.store.confirmHost({
    id: real.intent.id,
    version: real.intent.version,
    ownerId: real.intent.ownerId,
    sessionId: real.intent.sessionId,
    outcome: 'stopped',
    permissions: real.intent.permissions,
  });
  const restarted = real.store.advisor(ACTOR, {
    action: 'start',
    id: real.intent.id,
    version: real.intent.version,
  }).ticket;
  const nextIntent = real.store.hostIntent(restarted.id);
  real.confirmConnected(nextIntent);
  assert.notEqual(nextIntent.sessionId, real.intent.sessionId);
  assert.notEqual(nextIntent.version, real.intent.version);

  // The old snapshot's raw session and version are now stale.
  assert.equal(publisher.publish([firstEntry]), false);
  assert.deepEqual(readFileJson(file), []);

  const nextEntry = entry({
    ticketId: nextIntent.id,
    version: nextIntent.version,
    ownerId: ACTOR.id,
    site: ACTOR.site,
    sessionId: nextIntent.sessionId,
    observedAt: NOW,
  });
  assert.equal(publisher.publish([nextEntry]), true);

  const nextSample = read(
    real.store,
    ACTOR,
    nextIntent.id,
    nextIntent.version,
  ).sample;
  assert.equal(
    nextSample.sessionId,
    publicSessionId({
      ticketId: nextIntent.id,
      ownerId: ACTOR.id,
      version: nextIntent.version,
      sessionId: nextIntent.sessionId,
    }),
  );
  assert.notEqual(nextSample.sessionId, nextIntent.sessionId);
  assert.ok(!JSON.stringify(nextSample).includes(nextIntent.sessionId));
  assert.ok(!JSON.stringify(nextSample).includes(real.intent.sessionId));
});

test('write failures throw and clean up the exclusive temp file', (t) => {
  const { dir, file } = withTempFile(t);
  const store = createStore([ticket()]);

  // Target is an existing directory, so the atomic rename fails.
  fs.mkdirSync(file);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);
  assert.throws(() => publisher.publish([entry()]));
  assert.deepEqual(fs.readdirSync(dir), ['quality.json']);

  // Missing parent directory also fails cleanly without leftovers.
  process.env.RETE_SUPPORT_QUALITY_FILE = path.join(dir, 'missing', 'quality.json');
  assert.throws(() => publisher.publish([entry()]));
  assert.deepEqual(fs.readdirSync(dir), ['quality.json']);
});

test('publishing without a configured file is a no-op', (t) => {
  const previous = process.env.RETE_SUPPORT_QUALITY_FILE;
  delete process.env.RETE_SUPPORT_QUALITY_FILE;
  t.after(() => {
    if (previous === undefined) delete process.env.RETE_SUPPORT_QUALITY_FILE;
    else process.env.RETE_SUPPORT_QUALITY_FILE = previous;
  });
  const store = createStore([ticket()]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);
  assert.equal(publisher.publish([entry()]), false);
});
