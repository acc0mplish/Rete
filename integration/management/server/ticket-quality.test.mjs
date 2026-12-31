import test from 'node:test';
import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { spawnSync } from 'node:child_process';

import { readTicketQuality } from './ticket-quality.mjs';

const ACTOR = { id: 'owner-1', site: 'site-a' };
const BODY = { action: 'quality', id: 'ticket-1', version: 7 };
const BASE = 1000000;
const FRESH_NOW = () => BASE + 4000;
const SAMPLE_KEYS = [
  'sessionId',
  'observedAt',
  'codec',
  'rttMs',
  'lossPermille',
  'fps',
  'width',
  'height',
  'target',
];

function makeTicket(overrides = {}) {
  return {
    id: 'ticket-1',
    state: 'active',
    version: 7,
    ownerId: 'owner-1',
    permissions: { allowViewScreen: true },
    ...overrides,
  };
}

function makeEntry(overrides = {}) {
  return {
    ticketId: 'ticket-1',
    version: 7,
    ownerId: 'owner-1',
    site: 'site-a',
    sessionId: 'session-1',
    observedAt: BASE,
    codec: 'av1',
    rttMs: 42,
    lossPermille: 3,
    fps: 60,
    width: 1920,
    height: 1080,
    target: { codec: 'h264', fps: 30 },
    ...overrides,
  };
}

function makeStore(items) {
  const calls = [];
  return {
    calls,
    advisor(actor, command) {
      calls.push({ actor, command });
      return { items };
    },
  };
}

function makeDir(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-ticket-quality-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function setSnapshotEnv(t, value) {
  const previous = process.env.RETE_SUPPORT_QUALITY_FILE;
  if (value === undefined) {
    delete process.env.RETE_SUPPORT_QUALITY_FILE;
  } else {
    process.env.RETE_SUPPORT_QUALITY_FILE = value;
  }
  t.after(() => {
    if (previous === undefined) {
      delete process.env.RETE_SUPPORT_QUALITY_FILE;
    } else {
      process.env.RETE_SUPPORT_QUALITY_FILE = previous;
    }
  });
}

function writeAtomic(file, contents) {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  const payload = Array.isArray(contents) ? JSON.stringify(contents) : contents;
  fs.writeFileSync(tmp, payload);
  fs.renameSync(tmp, file);
}

function setupSnapshot(t, entries) {
  const dir = makeDir(t);
  const file = path.join(dir, 'quality.json');
  writeAtomic(file, JSON.stringify(entries));
  setSnapshotEnv(t, file);
  return file;
}

function expectNotFound(fn) {
  let thrown;
  try {
    fn();
  } catch (error) {
    thrown = error;
  }
  assert.ok(thrown instanceof Error, 'expected a thrown error');
  assert.equal(thrown.status, 404);
  assert.equal(thrown.message, 'not-found');
  return thrown;
}

test('returns a fresh read-only sample for the active owner with exact version', (t) => {
  const file = setupSnapshot(t, [makeEntry()]);
  const before = fs.readFileSync(file, 'utf8');
  const store = makeStore([makeTicket()]);

  const result = readTicketQuality(store, ACTOR, BODY, FRESH_NOW);

  assert.deepEqual(result, {
    sample: {
      sessionId: 'session-1',
      observedAt: BASE,
      codec: 'av1',
      rttMs: 42,
      lossPermille: 3,
      fps: 60,
      width: 1920,
      height: 1080,
      target: { codec: 'h264', fps: 30 },
    },
  });
  assert.deepEqual(Object.keys(result.sample), SAMPLE_KEYS);
  assert.equal(store.calls.length, 1);
  assert.deepEqual(store.calls[0], { actor: ACTOR, command: { action: 'list' } });
  assert.equal(fs.readFileSync(file, 'utf8'), before, 'snapshot must remain read-only');
});

test('keeps measured observation and target goal strictly distinct', (t) => {
  setupSnapshot(t, [
    makeEntry({
      codec: 'av1High',
      fps: 60,
      rttMs: 25,
      target: { codec: 'h264', fps: 30 },
    }),
  ]);

  const result = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW);

  assert.equal(result.sample.codec, 'av1High');
  assert.equal(result.sample.fps, 60);
  assert.deepEqual(result.sample.target, { codec: 'h264', fps: 30 });
  assert.notEqual(result.sample.target, undefined);
});

test('preserves a distinct target even when values match and allows a null target', (t) => {
  setupSnapshot(t, [makeEntry({ codec: 'h264', fps: 30, target: { codec: 'h264', fps: 30 } })]);
  const withGoal = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW);
  assert.equal(withGoal.sample.codec, 'h264');
  assert.deepEqual(withGoal.sample.target, { codec: 'h264', fps: 30 });

  setupSnapshot(t, [makeEntry({ target: null })]);
  const withoutGoal = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW);
  assert.equal(withoutGoal.sample.target, null);
  assert.equal(withoutGoal.sample.codec, 'av1');
});

test('accepts every allowlisted codec for measurement and target', (t) => {
  for (const codec of ['av1', 'h265', 'h264', 'av1High', 'riv']) {
    setupSnapshot(t, [makeEntry({ codec, target: { codec, fps: 24 } })]);
    const result = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW);
    assert.equal(result.sample.codec, codec);
    assert.deepEqual(result.sample.target, { codec, fps: 24 });
  }
});

test('treats measurements as fresh only before the 15000 ms window', (t) => {
  setupSnapshot(t, [makeEntry({ observedAt: BASE })]);

  const exactNow = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE);
  assert.equal(exactNow.sample.observedAt, BASE);

  const almostStale = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 14999);
  assert.equal(almostStale.sample.observedAt, BASE);

  const stale = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 15000);
  assert.deepEqual(stale, { sample: null });

  const older = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 60000);
  assert.deepEqual(older, { sample: null });
});

test('rejects future-timestamped measurements', (t) => {
  setupSnapshot(t, [makeEntry({ observedAt: BASE + 1 })]);

  const result = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE);
  assert.deepEqual(result, { sample: null });

  const exactlyNow = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 1);
  assert.equal(exactlyNow.sample.observedAt, BASE + 1);
});

test('returns updated fresh measurements after atomic snapshot replacement', (t) => {
  const dir = makeDir(t);
  const file = path.join(dir, 'quality.json');
  setSnapshotEnv(t, file);

  writeAtomic(file, [makeEntry()]);
  const first = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 1000);
  assert.equal(first.sample.fps, 60);
  assert.equal(first.sample.codec, 'av1');

  writeAtomic(file, [
    makeEntry({
      sessionId: 'session-2',
      observedAt: BASE + 5000,
      codec: 'riv',
      rttMs: 12,
      lossPermille: 0,
      fps: 120,
      width: 2560,
      height: 1440,
      target: null,
    }),
  ]);
  const second = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 6000);
  assert.deepEqual(second, {
    sample: {
      sessionId: 'session-2',
      observedAt: BASE + 5000,
      codec: 'riv',
      rttMs: 12,
      lossPermille: 0,
      fps: 120,
      width: 2560,
      height: 1440,
      target: null,
    },
  });

  const stale = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, () => BASE + 5000 + 15000);
  assert.deepEqual(stale, { sample: null });
});

test('handoff requires the new owner, new version, and matching snapshot', (t) => {
  const dir = makeDir(t);
  const file = path.join(dir, 'quality.json');
  setSnapshotEnv(t, file);

  const newOwner = { id: 'owner-2', site: 'site-a' };
  const handedOffTicket = makeTicket({ ownerId: 'owner-2', version: 8 });
  const newBody = { action: 'quality', id: 'ticket-1', version: 8 };
  const handedOffEntry = makeEntry({ ownerId: 'owner-2', version: 8, sessionId: 'session-new' });

  // Monitor has not yet published the handoff; old owner's snapshot is stale.
  writeAtomic(file, [makeEntry()]);
  assert.deepEqual(
    readTicketQuality(makeStore([handedOffTicket]), newOwner, newBody, FRESH_NOW),
    { sample: null },
  );

  // Old owner and old version can no longer read the ticket.
  expectNotFound(() =>
    readTicketQuality(makeStore([handedOffTicket]), ACTOR, BODY, FRESH_NOW),
  );
  expectNotFound(() =>
    readTicketQuality(makeStore([handedOffTicket]), ACTOR, newBody, FRESH_NOW),
  );
  expectNotFound(() =>
    readTicketQuality(makeStore([handedOffTicket]), newOwner, BODY, FRESH_NOW),
  );

  // Snapshot with the new owner but old version is still stale.
  writeAtomic(file, [makeEntry({ ownerId: 'owner-2', version: 7 })]);
  assert.deepEqual(
    readTicketQuality(makeStore([handedOffTicket]), newOwner, newBody, FRESH_NOW),
    { sample: null },
  );

  // Fully updated snapshot yields the new owner's sample.
  writeAtomic(file, [handedOffEntry]);
  const result = readTicketQuality(makeStore([handedOffTicket]), newOwner, newBody, FRESH_NOW);
  assert.equal(result.sample.sessionId, 'session-new');
});

test('termination and view permission revocation yield not-found without reading scope', (t) => {
  setupSnapshot(t, [makeEntry()]);

  for (const state of ['terminated', 'ended', 'closed', 'pending']) {
    expectNotFound(() =>
      readTicketQuality(makeStore([makeTicket({ state })]), ACTOR, BODY, FRESH_NOW),
    );
  }

  for (const permissions of [
    { allowViewScreen: false },
    { allowViewScreen: 'true' },
    {},
    null,
  ]) {
    expectNotFound(() =>
      readTicketQuality(makeStore([makeTicket({ permissions })]), ACTOR, BODY, FRESH_NOW),
    );
  }
});

test('scope mismatches throw a generic 404 without assignment details', (t) => {
  setupSnapshot(t, [makeEntry()]);

  const cases = [
    () => readTicketQuality(makeStore([makeTicket({ ownerId: 'owner-2' })]), ACTOR, BODY, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket({ version: 8 })]), ACTOR, BODY, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket({ id: 'ticket-2' })]), ACTOR, BODY, FRESH_NOW),
    () => readTicketQuality(makeStore([]), ACTOR, BODY, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), { id: 'other', site: 'site-a' }, BODY, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), ACTOR, { ...BODY, version: 7.5 }, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), ACTOR, { ...BODY, version: -1 }, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), ACTOR, { ...BODY, id: '' }, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), ACTOR, { ...BODY, action: 'list' }, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), ACTOR, null, FRESH_NOW),
    () => readTicketQuality(makeStore([makeTicket()]), null, BODY, FRESH_NOW),
  ];

  for (const run of cases) {
    const error = expectNotFound(run);
    assert.ok(!error.message.includes('owner-2'));
    assert.ok(!error.message.includes('ticket-1'));
    assert.ok(!error.message.includes('site-a'));
  }
});

test('advisor failures are normalized to a generic 404', () => {
  const throwingStore = {
    advisor() {
      throw Object.assign(new Error('ticket-1 assigned to owner-2 at site-a'), { status: 500 });
    },
  };
  expectNotFound(() => readTicketQuality(throwingStore, ACTOR, BODY, FRESH_NOW));

  const badShape = { advisor: () => ({ items: 'nope' }) };
  expectNotFound(() => readTicketQuality(badShape, ACTOR, BODY, FRESH_NOW));

  const duplicateTickets = makeStore([makeTicket(), makeTicket()]);
  expectNotFound(() => readTicketQuality(duplicateTickets, ACTOR, BODY, FRESH_NOW));
});

test('returns sample null when the snapshot is unconfigured or unreadable', (t) => {
  setSnapshotEnv(t, undefined);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  setSnapshotEnv(t, '');
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  const missing = path.join(makeDir(t), 'missing.json');
  setSnapshotEnv(t, missing);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );
});

test('rejects non-regular files and symlinks', (t) => {
  const dir = makeDir(t);
  setSnapshotEnv(t, dir);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  const target = path.join(dir, 'target.json');
  fs.writeFileSync(target, JSON.stringify([makeEntry()]));
  const link = path.join(dir, 'link.json');
  fs.symlinkSync(target, link);
  setSnapshotEnv(t, link);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  const fifo = path.join(dir, 'fifo.json');
  const made = spawnSync('mkfifo', [fifo]);
  if (made.status === 0) {
    setSnapshotEnv(t, fifo);
    assert.deepEqual(
      readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
      { sample: null },
    );
  }
});

test('bounds snapshot size at 1 MiB and requires valid JSON array', (t) => {
  const dir = makeDir(t);
  const file = path.join(dir, 'quality.json');
  setSnapshotEnv(t, file);

  writeAtomic(file, '{not json');
  assert.deepEqual(readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW), {
    sample: null,
  });

  writeAtomic(file, JSON.stringify(makeEntry()));
  assert.deepEqual(readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW), {
    sample: null,
  });

  const json = JSON.stringify([makeEntry()]);
  const exact = json + ' '.repeat(1024 * 1024 - json.length);
  assert.equal(Buffer.byteLength(exact), 1024 * 1024);
  writeAtomic(file, exact);
  assert.equal(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW).sample.sessionId,
    'session-1',
  );

  const oversized = json + ' '.repeat(1024 * 1024 - json.length + 1);
  assert.equal(Buffer.byteLength(oversized), 1024 * 1024 + 1);
  writeAtomic(file, oversized);
  assert.deepEqual(readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW), {
    sample: null,
  });
});

test('rejects duplicate matches and unrelated ticket entries are ignored', (t) => {
  setupSnapshot(t, [makeEntry(), makeEntry()]);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  setupSnapshot(t, [makeEntry(), makeEntry({ version: 6, sessionId: 'old-session' })]);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  setupSnapshot(t, [
    makeEntry({ ticketId: 'ticket-2', sessionId: 'other-session' }),
    makeEntry(),
  ]);
  const result = readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW);
  assert.equal(result.sample.sessionId, 'session-1');
});

test('snapshot must match ticket version, owner, and actor site', (t) => {
  setupSnapshot(t, [makeEntry({ version: 6 })]);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  setupSnapshot(t, [makeEntry({ ownerId: 'owner-2' })]);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );

  setupSnapshot(t, [makeEntry({ site: 'site-b' })]);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );
});

test('validates allowlisted fields and safe integers strictly', (t) => {
  const invalidEntries = [
    makeEntry({ extra: 'credential' }),
    makeEntry({ actorToken: 'secret' }),
    (() => {
      const { target, ...rest } = makeEntry();
      return rest;
    })(),
    makeEntry({ codec: 'vp9' }),
    makeEntry({ codec: 'h264 ' }),
    makeEntry({ rttMs: -1 }),
    makeEntry({ rttMs: 1.5 }),
    makeEntry({ rttMs: Number.MAX_SAFE_INTEGER + 1 }),
    makeEntry({ lossPermille: 1001 }),
    makeEntry({ lossPermille: -1 }),
    makeEntry({ fps: 59.94 }),
    makeEntry({ width: 1920.5 }),
    makeEntry({ height: -1080 }),
    makeEntry({ observedAt: 1.5 }),
    makeEntry({ version: 7.5 }),
    makeEntry({ ownerId: '' }),
    makeEntry({ sessionId: 12 }),
    makeEntry({ site: '' }),
    makeEntry({ target: { codec: 'vp9', fps: 30 } }),
    makeEntry({ target: { codec: 'h264', fps: 30.5 } }),
    makeEntry({ target: { codec: 'h264' } }),
    makeEntry({ target: { codec: 'h264', fps: 30, bitrate: 1000 } }),
    makeEntry({ target: 'h264' }),
  ];

  for (const invalid of invalidEntries) {
    setupSnapshot(t, [invalid]);
    assert.deepEqual(
      readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
      { sample: null },
      `expected null for ${JSON.stringify(invalid)}`,
    );
  }

  // A malformed unrelated entry invalidates the snapshot as a whole.
  setupSnapshot(t, [
    makeEntry({ ticketId: 'ticket-2', codec: 'vp9' }),
    makeEntry(),
  ]);
  assert.deepEqual(
    readTicketQuality(makeStore([makeTicket()]), ACTOR, BODY, FRESH_NOW),
    { sample: null },
  );
});
