import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { createQualityPublisher, readTicketQuality } from './ticket-quality.mjs';

const ACTOR = { id: 'owner-1', site: 'site-a' };
const BODY = { action: 'quality', id: 'ticket-1', version: 7 };
const BASE = 2000000;
const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const ENTRY_KEYS = [
  'ticketId', 'version', 'ownerId', 'site', 'sessionId', 'observedAt',
  'codec', 'rttMs', 'lossPermille', 'fps', 'width', 'height', 'target',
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

function makeStore(items, confirmedSession) {
  const store = { advisor: () => ({ items }) };
  if (confirmedSession !== undefined) store.confirmedSession = confirmedSession;
  return store;
}

function confirmSession(sessionId, {
  actor = ACTOR,
  ticketId = 'ticket-1',
  version = 7,
} = {}) {
  return (actualActor, actualTicketId, actualVersion) => {
    if (!actualActor || actualActor.id !== actor.id || actualActor.site !== actor.site) return null;
    if (actualTicketId !== ticketId || actualVersion !== version) return null;
    return sessionId;
  };
}

function publicSessionId(entry) {
  return createHash('sha256')
    .update(
      JSON.stringify([
        'ticket-quality-v1',
        entry.site,
        entry.ownerId,
        entry.ticketId,
        entry.version,
        entry.sessionId,
      ])
    )
    .digest('hex');
}

function assertPublicSample(sample, entry) {
  assert.ok(sample, 'public sample is present');
  assert.deepEqual(Object.keys(sample).sort(), [
    'codec', 'fps', 'height', 'lossPermille', 'observedAt', 'rttMs', 'sessionId', 'target', 'width',
  ]);
  assert.equal(sample.sessionId, publicSessionId(entry));
  assert.notEqual(sample.sessionId, entry.sessionId);
  const serialized = JSON.stringify(sample);
  assert.ok(!serialized.includes(entry.sessionId), 'raw session id is not exposed');
  assert.ok(!serialized.includes(entry.ownerId), 'owner id is not exposed');
  assert.ok(!serialized.includes(entry.site), 'site is not exposed');
  assert.ok(!serialized.includes(entry.ticketId), 'ticket id is not exposed');
}

function setup(t) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'rete-quality-publisher-'));
  const file = path.join(dir, 'quality.json');
  const previous = process.env.RETE_SUPPORT_QUALITY_FILE;
  process.env.RETE_SUPPORT_QUALITY_FILE = file;
  t.after(() => {
    if (previous === undefined) {
      delete process.env.RETE_SUPPORT_QUALITY_FILE;
    } else {
      process.env.RETE_SUPPORT_QUALITY_FILE = previous;
    }
    fs.rmSync(dir, { recursive: true, force: true });
  });
  return { dir, file };
}

function scopeOf(entry) {
  return {
    ticketId: entry.ticketId,
    ownerId: entry.ownerId,
    site: entry.site,
    version: entry.version,
    sessionId: entry.sessionId,
  };
}

function read(store, actor = ACTOR, body = BODY, at = BASE + 1000) {
  return readTicketQuality(store, actor, body, () => at);
}

test('roundtrips publish and target changes through readTicketQuality', (t) => {
  const { dir, file } = setup(t);
  let now = BASE + 1000;
  const publisher = createQualityPublisher(file, () => now);

  assert.equal(publisher.publish(makeEntry({ observedAt: BASE })), true);
  const first = read(makeStore([makeTicket()], confirmSession('session-1')), ACTOR, BODY, BASE + 1000);
  assertPublicSample(first.sample, makeEntry({ observedAt: BASE }));
  assert.equal(first.sample.codec, 'av1');
  assert.equal(first.sample.fps, 60);
  assert.deepEqual(first.sample.target, { codec: 'h264', fps: 30 });
  assert.deepEqual(Object.keys(JSON.parse(fs.readFileSync(file, 'utf8'))[0]), ENTRY_KEYS);
  assert.deepEqual(fs.readdirSync(dir), ['quality.json']);
  if (process.platform !== 'win32') {
    assert.equal(fs.statSync(file).mode & 0o777, 0o600);
  }

  now = BASE + 5000;
  const updated = makeEntry({
    observedAt: BASE + 4000,
    codec: 'riv',
    rttMs: 11,
    fps: 120,
    target: { codec: 'av1', fps: 60 },
  });
  assert.equal(publisher.publish(updated), true);
  const second = read(makeStore([makeTicket()], confirmSession('session-1')), ACTOR, BODY, BASE + 6000);
  assertPublicSample(second.sample, updated);
  assert.equal(second.sample.codec, 'riv');
  assert.equal(second.sample.fps, 120);
  assert.deepEqual(second.sample.target, { codec: 'av1', fps: 60 });
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8')).length, 1);

  assert.equal(publisher.publish(makeEntry({ observedAt: BASE + 5000, target: null })), true);
  assert.equal(
    read(makeStore([makeTicket()], confirmSession('session-1')), ACTOR, BODY, BASE + 6000).sample.target,
    null
  );

  assert.equal(publisher.publish(makeEntry({ observedAt: BASE + 5000, lossPermille: null })), true);
  const nullLoss = read(makeStore([makeTicket()], confirmSession('session-1')), ACTOR, BODY, BASE + 6000);
  assertPublicSample(nullLoss.sample, makeEntry({ observedAt: BASE + 5000, lossPermille: null }));
  assert.equal(nullLoss.sample.lossPermille, null);
  assert.equal(JSON.parse(fs.readFileSync(file, 'utf8'))[0].lossPermille, null);

  const legacyEntry = makeEntry({
    sessionId: 's'.repeat(201),
    width: 0,
    height: 0,
    fps: 0,
    target: { codec: 'h264', fps: 0 },
  });
  fs.writeFileSync(file, JSON.stringify([legacyEntry]));
  const legacy = read(makeStore([makeTicket()], confirmSession(legacyEntry.sessionId)), ACTOR, BODY, BASE + 1000);
  assert.equal(legacy.sample.width, 0, 'reader accepts legacy values');
  assertPublicSample(legacy.sample, legacyEntry);
});

test('rejects invalid, future, stale, and regressive entries without writing', (t) => {
  const { file } = setup(t);
  const publisher = createQualityPublisher(file, () => BASE + 1000);

  const invalidEntries = [
    null, [], makeEntry({ extra: 'secret' }), makeEntry({ codec: 'vp9' }),
    makeEntry({ lossPermille: 1001 }), makeEntry({ lossPermille: -1 }),
    makeEntry({ lossPermille: '3' }), makeEntry({ target: { codec: 'h264' } }),
    makeEntry({ sessionId: 's'.repeat(201) }), makeEntry({ width: 0 }), makeEntry({ height: 0 }),
    makeEntry({ target: { codec: 'h264', fps: 0 } }), makeEntry({ observedAt: 0 }),
    (() => { const { target, ...rest } = makeEntry(); return rest; })(), (() => { const { lossPermille, ...rest } = makeEntry(); return rest; })(),
  ];
  for (const bad of invalidEntries) {
    assert.equal(publisher.publish(bad), false);
  }
  assert.equal(publisher.publish(makeEntry({ observedAt: BASE + 1001 })), false, 'future');
  assert.equal(fs.existsSync(file), false);
  assert.equal(publisher.publish(makeEntry({ observedAt: BASE })), true);

  const before = fs.readFileSync(file, 'utf8');
  assert.equal(publisher.publish(makeEntry({ observedAt: BASE - 1 })), false, 'regressive');
  assert.equal(publisher.publish(makeEntry({ observedAt: BASE + 1002 })), false, 'future');
  assert.equal(publisher.publish(makeEntry({ observedAt: BASE + 5000 })), false, 'future later');
  assert.equal(publisher.publish(makeEntry({ observedAt: BASE, fps: 30 })), true, 'equal timestamp ok');
  assert.notEqual(fs.readFileSync(file, 'utf8'), before);
  assert.equal(publisher.publish(makeEntry({ ticketId: 'ticket-2', sessionId: 's'.repeat(200), fps: 0 })), true, 'measured fps 0');

  const stalePublisher = createQualityPublisher(file, () => BASE + 15000), staleBefore = fs.readFileSync(file, 'utf8');
  assert.equal(stalePublisher.publish(makeEntry({ observedAt: BASE })), false, 'stale boundary');
  assert.equal(fs.readFileSync(file, 'utf8'), staleBefore);
  assert.equal(stalePublisher.publish(makeEntry({ observedAt: BASE + 1 })), true, 'just fresh');
  assert.equal(createQualityPublisher(file, () => Number.NaN).publish(makeEntry()), false);
  assert.equal(createQualityPublisher(file, () => -1).publish(makeEntry()), false);
});

test('keeps other active tickets and rejects scope mismatches without withdrawal', (t) => {
  const { file } = setup(t);
  let now = BASE + 1000;
  const publisher = createQualityPublisher(file, () => now);
  const otherEntry = makeEntry({
    ticketId: 'ticket-2',
    ownerId: 'owner-2',
    sessionId: 'session-2',
    observedAt: BASE + 500,
  });

  assert.equal(publisher.publish(makeEntry()), true);
  assert.equal(publisher.publish(otherEntry), true);
  now = BASE + 5000;
  const updated = makeEntry({ observedAt: BASE + 4000, fps: 90 });
  assert.equal(publisher.publish(updated), true);

  const snapshot = JSON.parse(fs.readFileSync(file, 'utf8'));
  assert.deepEqual(snapshot.map((item) => item.ticketId), ['ticket-1', 'ticket-2']);
  assert.equal(snapshot[0].fps, 90);
  assert.deepEqual(snapshot[1], otherEntry);
  const ticket2Store = makeStore(
    [makeTicket({ id: 'ticket-2', ownerId: 'owner-2' })],
    confirmSession('session-2', {
      actor: { id: 'owner-2', site: 'site-a' },
      ticketId: 'ticket-2',
      version: 7,
    })
  );
  const body2 = { action: 'quality', id: 'ticket-2', version: 7 };
  const ticket2Sample = read(
    ticket2Store,
    { id: 'owner-2', site: 'site-a' },
    body2,
    BASE + 1000
  ).sample;
  assertPublicSample(ticket2Sample, otherEntry);

  const before = fs.readFileSync(file, 'utf8');
  const mismatches = [
    makeEntry({ observedAt: BASE + 4500, sessionId: 'session-9' }),
    makeEntry({ observedAt: BASE + 4500, ownerId: 'owner-2' }),
    makeEntry({ observedAt: BASE + 4500, site: 'site-b' }),
    makeEntry({ observedAt: BASE + 4500, version: 8 }),
    makeEntry({ observedAt: BASE + 4500, version: 6 }),
    makeEntry({ observedAt: BASE + 3500 }),
  ];
  for (const entry of mismatches) {
    assert.equal(publisher.publish(entry), false, JSON.stringify(entry));
  }
  assert.equal(fs.readFileSync(file, 'utf8'), before);
});

test('handoff requires withdrawing the exact old scope before publishing the new one', (t) => {
  const { file } = setup(t);
  let now = BASE + 1000;
  const publisher = createQualityPublisher(file, () => now);
  const oldEntry = makeEntry({ observedAt: BASE });
  assert.equal(publisher.publish(oldEntry), true);

  const newOwner = { id: 'owner-2', site: 'site-a' };
  const newBody = { action: 'quality', id: 'ticket-1', version: 8 };
  const newOwnerStore = makeStore(
    [makeTicket({ ownerId: 'owner-2', version: 8 })],
    confirmSession('session-new', { actor: newOwner, ticketId: 'ticket-1', version: 8 })
  );
  const newEntry = makeEntry({
    ownerId: 'owner-2', version: 8, sessionId: 'session-new', observedAt: BASE + 4000,
  });

  assert.equal(publisher.publish(newEntry), false, 'unwithdrawn session mismatch');
  for (const badScope of [
    { ...scopeOf(oldEntry), sessionId: 'session-new' },
    { ...scopeOf(oldEntry), ownerId: 'owner-2' },
    { ...scopeOf(oldEntry), version: 8 },
    { ...scopeOf(oldEntry), site: 'site-b' },
    { ...scopeOf(oldEntry), ticketId: 'ticket-9' },
    null,
    { ticketId: 'ticket-1' },
  ]) {
    assert.equal(publisher.withdraw(badScope), false);
  }
  assert.equal(read(newOwnerStore, newOwner, newBody).sample, null);

  assert.equal(publisher.withdraw(scopeOf(oldEntry)), true);
  assert.deepEqual(read(newOwnerStore, newOwner, newBody), { sample: null });

  now = BASE + 6000;
  assert.equal(publisher.publish(newEntry), true);
  const result = read(newOwnerStore, newOwner, newBody, BASE + 6000);
  assertPublicSample(result.sample, newEntry);
  assert.equal(result.sample.ownerId, undefined);
  assert.equal(result.sample.observedAt, BASE + 4000);
  const oldOwnerStore = makeStore(
    [makeTicket({ ownerId: 'owner-2', version: 8 })],
    confirmSession('session-new', { actor: newOwner, ticketId: 'ticket-1', version: 8 })
  );
  assert.throws(() => read(oldOwnerStore, ACTOR, BODY), { status: 404 });
  assert.equal(publisher.withdraw(scopeOf(oldEntry)), false, 'old scope no longer present');
});

test('withdraw revokes by exact scope while preserving other tickets', (t) => {
  const { file } = setup(t);
  const publisher = createQualityPublisher(file, () => BASE + 1000);
  const entryA = makeEntry();
  const entryB = makeEntry({ ticketId: 'ticket-2', sessionId: 'session-2' });
  assert.equal(publisher.publish(entryA), true);
  assert.equal(publisher.publish(entryB), true);

  assert.equal(publisher.withdraw(scopeOf(entryA)), true);
  assert.deepEqual(read(makeStore([makeTicket()], confirmSession('session-1')), ACTOR, BODY), { sample: null });
  const ticket2 = makeStore(
    [makeTicket({ id: 'ticket-2' })],
    confirmSession('session-2', { ticketId: 'ticket-2', version: 7 })
  );
  const ticket2Sample = read(
    ticket2,
    ACTOR,
    { action: 'quality', id: 'ticket-2', version: 7 }
  ).sample;
  assertPublicSample(ticket2Sample, entryB);
  assert.equal(publisher.withdraw(scopeOf(entryA)), false, 'already withdrawn');
  assert.equal(publisher.withdraw(scopeOf(entryB)), true);
  assert.deepEqual(JSON.parse(fs.readFileSync(file, 'utf8')), []);

  const missing = createQualityPublisher(path.join(path.dirname(file), 'missing.json'), () => BASE);
  assert.equal(missing.withdraw(scopeOf(entryA)), false);
});

test('returns no sample without a matching confirmed host session proof', (t) => {
  const { file } = setup(t);
  const publisher = createQualityPublisher(file, () => BASE + 1000);
  const entry = makeEntry();
  assert.equal(publisher.publish(entry), true);
  const items = [makeTicket()];

  const positive = read(makeStore(items, confirmSession(entry.sessionId)), ACTOR, BODY);
  assertPublicSample(positive.sample, entry);

  const cases = [
    ['missing confirmedSession method', { advisor: () => ({ items }) }],
    ['null proof', makeStore(items, () => null)],
    ['undefined proof', makeStore(items, () => undefined)],
    ['empty proof', makeStore(items, () => '')],
    ['non-string proof', makeStore(items, () => 42)],
    ['unknown session proof', makeStore(items, confirmSession('unknown-session'))],
    ['throwing proof', makeStore(items, () => { throw new Error('session proof unavailable'); })],
    [
      'wrong actor proof',
      makeStore(items, confirmSession(entry.sessionId, { actor: { id: 'owner-2', site: 'site-a' } })),
    ],
    ['wrong ticket proof', makeStore(items, confirmSession(entry.sessionId, { ticketId: 'ticket-2' }))],
    ['wrong version proof', makeStore(items, confirmSession(entry.sessionId, { version: 8 }))],
  ];
  for (const [label, store] of cases) {
    assert.deepEqual(read(store, ACTOR, BODY), { sample: null }, label);
  }
});

test('fails closed on malformed snapshots and enforces the 1 MiB bound', (t) => {
  const { dir, file } = setup(t);
  const publisher = createQualityPublisher(file, () => BASE + 1000);

  for (const contents of [
    '{broken',
    JSON.stringify(makeEntry()),
    JSON.stringify([makeEntry({ codec: 'vp9' })]),
    JSON.stringify([makeEntry(), makeEntry()]),
  ]) {
    fs.writeFileSync(file, contents);
    assert.equal(publisher.publish(makeEntry()), false, contents);
    assert.equal(fs.readFileSync(file, 'utf8'), contents, 'malformed snapshot left untouched');
  }

  const entryBytes = Buffer.byteLength(JSON.stringify(makeEntry({ ticketId: 't-00000' }))) + 1;
  const count = Math.floor((MAX_SNAPSHOT_BYTES - 100) / entryBytes);
  const entries = Array.from({ length: count }, (_, index) => makeEntry({ ticketId: `t-${String(index).padStart(5, '0')}` }));
  const json = JSON.stringify(entries);
  assert.ok(Buffer.byteLength(json) <= MAX_SNAPSHOT_BYTES);
  fs.writeFileSync(file, json + ' '.repeat(MAX_SNAPSHOT_BYTES - Buffer.byteLength(json)));
  assert.equal(fs.statSync(file).size, MAX_SNAPSHOT_BYTES);
  assert.equal(publisher.publish(makeEntry({ ticketId: 'ticket-new' })), false, 'would exceed bound');
  assert.equal(fs.statSync(file).size, MAX_SNAPSHOT_BYTES, 'oversized publish left snapshot untouched');

  const linkDir = path.join(dir, 'links');
  fs.mkdirSync(linkDir);
  const target = path.join(linkDir, 'target.json');
  fs.writeFileSync(target, '[]');
  const link = path.join(linkDir, 'link.json');
  fs.symlinkSync(target, link);
  assert.equal(createQualityPublisher(link, () => BASE + 1000).publish(makeEntry()), false);
  assert.equal(createQualityPublisher(linkDir, () => BASE + 1000).publish(makeEntry()), false);
  assert.equal(createQualityPublisher('', () => BASE + 1000).publish(makeEntry()), false);
  assert.equal(
    createQualityPublisher(path.join(dir, 'absent-dir', 'quality.json'), () => BASE + 1000).publish(makeEntry()),
    false,
  );
});
