import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import {
  createTicketQualityPublisher,
  readTicketQuality,
} from './ticket-quality.mjs';

const NOW = 1800000000000;
const ACTOR = { id: 'op-1', site: 'site-a' };
const OTHER_ACTOR = { id: 'op-2', site: 'site-a' };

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
  return {
    items,
    throwOnList: false,
    advisor(actor, request) {
      if (request.action !== 'list') throw new Error('unexpected action');
      if (this.throwOnList) throw new Error('store unavailable');
      return { items: this.items };
    },
  };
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
      sessionId: 'session-1',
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

  assert.equal(publisher.publish([entry({ target: null })]), true);
  assert.deepEqual(read(store, ACTOR, 't-1', 1).sample.target, null);
  assert.deepEqual(fs.readdirSync(dir), ['quality.json']);
});

test('each publish replaces the prior snapshot and empty publish closes it', (t) => {
  const { file } = withTempFile(t);
  const store = createStore([ticket(), ticket({ id: 't-2' })]);
  const publisher = createTicketQualityPublisher(store, ACTOR, () => NOW);

  assert.equal(publisher.publish([entry()]), true);
  assert.deepEqual(read(store, ACTOR, 't-1', 1).sample.sessionId, 'session-1');

  assert.equal(
    publisher.publish([entry({ ticketId: 't-2', sessionId: 'session-2' })]),
    true,
  );
  assert.equal(readFileJson(file).length, 1);
  assert.equal(readFileJson(file)[0].ticketId, 't-2');
  assert.deepEqual(read(store, ACTOR, 't-1', 1), { sample: null });
  assert.deepEqual(read(store, ACTOR, 't-2', 1).sample.sessionId, 'session-2');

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
  assert.equal(read(store, OTHER_ACTOR, 't-1', 2).sample.observedAt, NOW - 500);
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
  assert.equal(read(store, ACTOR, 't-1', 2).sample.sessionId, 'session-1');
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
  assert.equal(read(store, ACTOR, 't-1', 1).sample.sessionId, 'session-1');
  assert.equal(read(store, ACTOR, 't-2', 1).sample.sessionId, 'session-2');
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
