import test from 'node:test';
import assert from 'node:assert/strict';
import { consumeQualityStream } from './ticket-quality-stream.mjs';

const SCOPE = Object.freeze({
  ticketId: 'ticket-1',
  version: 4,
  ownerId: 'actor-1',
  site: 'site-1',
  sessionId: 'session-1',
});
const MAX_LINE_BYTES = 16384;

function scopeCopy(overrides = {}) {
  return { ...SCOPE, ...overrides };
}

function entry(overrides = {}) {
  return {
    ticketId: 'ticket-1',
    version: 4,
    ownerId: 'actor-1',
    site: 'site-1',
    sessionId: 'session-1',
    observedAt: 1700000000000,
    codec: 'h264',
    rttMs: 20,
    lossPermille: null,
    fps: 30,
    width: 1280,
    height: 720,
    target: null,
    ...overrides,
  };
}

function jsonLine(value) {
  return Buffer.from(`${JSON.stringify(value)}\n`, 'utf8');
}

function rawLine(text) {
  return Buffer.from(`${text}\n`, 'utf8');
}

function inputFrom(parts, failure) {
  return {
    async *[Symbol.asyncIterator]() {
      for (const part of parts) yield part;
      if (failure) throw failure;
    },
  };
}

function clone(value) {
  return JSON.parse(JSON.stringify(value));
}

// Records every publish call and optionally overrides its boolean result.
function recorder(onPublish) {
  const calls = [];
  const publisher = {
    publish(entries) {
      if (!Array.isArray(entries)) throw new Error('publisher expected an entries array');
      calls.push(clone(entries));
      return onPublish ? onPublish(entries, calls.length) : true;
    },
  };
  return { publisher, calls };
}

test('publishes sequential updates and withdrawal in order, clearing on start and EOF', async () => {
  const first = entry({ observedAt: 1700000001000 });
  const second = entry({ observedAt: 1700000002000, rttMs: 35, fps: 24 });
  const firstLine = jsonLine([first]);
  const withdrawal = rawLine('[]');
  const secondLine = jsonLine([second]);
  // Split chunks inside lines, before the delimiter, and at the delimiter.
  const input = inputFrom([
    firstLine.subarray(0, 11),
    firstLine.subarray(11),
    withdrawal.subarray(0, 1),
    withdrawal.subarray(1),
    secondLine.subarray(0, secondLine.length - 1),
    secondLine.subarray(secondLine.length - 1),
  ]);
  const { publisher, calls } = recorder();

  const ok = await consumeQualityStream({ input, publisher, scope: scopeCopy() });

  assert.equal(ok, true);
  assert.deepEqual(calls, [[], [first], [], [second], []]);
});

test('reassembles UTF-8 characters split across chunk boundaries', async () => {
  const site = 'síté-1';
  const sample = entry({ site });
  const line = jsonLine([sample]);
  // Cut inside the two-byte UTF-8 encoding of "í".
  const cut = line.indexOf(Buffer.from('í', 'utf8')) + 1;
  assert.ok(cut > 1 && cut < line.length);
  const { publisher, calls } = recorder();

  const ok = await consumeQualityStream({
    input: inputFrom([line.subarray(0, cut), line.subarray(cut)]),
    publisher,
    scope: scopeCopy({ site }),
  });

  assert.equal(ok, true);
  assert.deepEqual(calls, [[], [sample], []]);
});

test('rejects blank lines, malformed lines, and non-single-entry arrays', async () => {
  const sample = entry();
  const cases = [
    ['blank line', Buffer.from('\n', 'utf8'), [[], []]],
    ['blank line after entry', Buffer.concat([jsonLine([sample]), Buffer.from('\n', 'utf8')]), [[], [sample], []]],
    ['malformed JSON', rawLine('{"ticketId":'), [[], []]],
    ['bare entry object', rawLine(JSON.stringify(sample)), [[], []]],
    ['multiple entries', jsonLine([sample, entry({ observedAt: 2 })]), [[], []]],
    ['null entry', jsonLine([null]), [[], []]],
    ['invalid UTF-8', Buffer.concat([Buffer.from([0xff]), Buffer.from('\n')]), [[], []]],
  ];

  for (const [name, bytes, expectedCalls] of cases) {
    const { publisher, calls } = recorder();
    const ok = await consumeQualityStream({
      input: inputFrom([bytes, jsonLine([entry({ observedAt: 3 })])]),
      publisher,
      scope: scopeCopy(),
    });
    assert.equal(ok, false, name);
    assert.deepEqual(calls, expectedCalls, name);
  }
});

test('accepts a line of exactly 16384 bytes and rejects oversized lines', async () => {
  const sample = entry();
  const compact = Buffer.from(JSON.stringify([sample]), 'utf8');
  const padding = MAX_LINE_BYTES - compact.length;
  assert.ok(padding > 0);

  const exact = Buffer.concat([
    Buffer.from('[', 'utf8'),
    Buffer.alloc(padding, 0x20),
    compact.subarray(1),
    Buffer.from('\n', 'utf8'),
  ]);
  assert.equal(exact.length, MAX_LINE_BYTES + 1);

  {
    const { publisher, calls } = recorder();
    const ok = await consumeQualityStream({
      input: inputFrom([exact.subarray(0, 1000), exact.subarray(1000)]),
      publisher,
      scope: scopeCopy(),
    });
    assert.equal(ok, true, 'exact limit is accepted');
    assert.deepEqual(calls, [[], [sample], []]);
  }

  const oversized = Buffer.concat([
    Buffer.from('[', 'utf8'),
    Buffer.alloc(padding + 1, 0x20),
    compact.subarray(1),
  ]);
  assert.equal(oversized.length, MAX_LINE_BYTES + 1);

  for (const parts of [
    [Buffer.concat([oversized, Buffer.from('\n', 'utf8')])],
    [oversized.subarray(0, 6000), oversized.subarray(6000)],
  ]) {
    const { publisher, calls } = recorder();
    const ok = await consumeQualityStream({
      input: inputFrom(parts),
      publisher,
      scope: scopeCopy(),
    });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], []]);
  }
});

test('treats an unterminated trailing line as truncated and clears', async () => {
  const sample = entry();
  const line = jsonLine([sample]);
  const truncated = line.subarray(0, line.length - 1);

  {
    const { publisher, calls } = recorder();
    const ok = await consumeQualityStream({
      input: inputFrom([truncated]),
      publisher,
      scope: scopeCopy(),
    });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], []]);
  }

  // Also truncated in the middle of a JSON token at EOF.
  {
    const { publisher, calls } = recorder();
    const ok = await consumeQualityStream({
      input: inputFrom([line.subarray(0, 20)]),
      publisher,
      scope: scopeCopy(),
    });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], []]);
  }
});

test('rejects foreign-scope entries and stops processing', async () => {
  const valid = entry();
  const foreign = [
    entry({ ticketId: 'ticket-2' }),
    entry({ version: 5 }),
    entry({ ownerId: 'actor-2' }),
    entry({ site: 'site-2' }),
    entry({ sessionId: 'session-2' }),
    (({ sessionId, ...rest }) => rest)(entry()),
  ];

  for (const bad of foreign) {
    const { publisher, calls } = recorder();
    const ok = await consumeQualityStream({
      input: inputFrom([jsonLine([bad]), jsonLine([valid])]),
      publisher,
      scope: scopeCopy(),
    });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], []], `foreign entry ${JSON.stringify(bad)}`);
  }
});

test('returns false and clears when the publisher rejects or fails', async () => {
  const sample = entry();
  const input = () => inputFrom([jsonLine([sample]), jsonLine([entry({ observedAt: 2 })])]);

  // Boolean rejection on an entry publish.
  {
    const { publisher, calls } = recorder((entries) => entries.length === 0);
    const ok = await consumeQualityStream({ input: input(), publisher, scope: scopeCopy() });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], [sample], []]);
  }

  // Exception on an entry publish.
  {
    const { publisher, calls } = recorder((entries) => {
      if (entries.length > 0) throw new Error('publish failed');
      return true;
    });
    const ok = await consumeQualityStream({ input: input(), publisher, scope: scopeCopy() });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], [sample], []]);
  }

  // Cleanup itself throws; the failure must still resolve to false.
  {
    let clears = 0;
    const { publisher, calls } = recorder((entries) => {
      if (entries.length > 0) throw new Error('publish failed');
      clears += 1;
      if (clears > 1) throw new Error('clear failed');
      return true;
    });
    const ok = await consumeQualityStream({ input: input(), publisher, scope: scopeCopy() });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], [sample], []]);
  }

  // Initial clear fails: no entry is published.
  {
    const { publisher, calls } = recorder((entries) => entries.length > 0);
    const ok = await consumeQualityStream({ input: input(), publisher, scope: scopeCopy() });
    assert.equal(ok, false);
    assert.ok(calls.every((entries) => entries.length === 0));
  }

  // Input stream error after a valid entry clears the snapshot.
  {
    const { publisher, calls } = recorder();
    const failing = inputFrom([jsonLine([sample])], new Error('stream failed'));
    const ok = await consumeQualityStream({ input: failing, publisher, scope: scopeCopy() });
    assert.equal(ok, false);
    assert.deepEqual(calls, [[], [sample], []]);
  }
});
