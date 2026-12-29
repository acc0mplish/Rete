import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { PassThrough } from 'node:stream';
import test from 'node:test';
import { createHostStream } from './host-stream.mjs';

const epoch = Date.UTC(2026, 11, 29);
const binding = { id: 'synthetic-pc', generation: 1, os: 'macos', version: '1.2.3' };
const available = { profile: 'full', modules: { 'core.host': 'available' } };
const permissionRequired = { profile: 'full', modules: { 'core.host': 'permission-required' } };
const privateText = 'private-stream-diagnostic';
const events = ['data', 'end', 'close', 'error'];

function sample(sampledAt = epoch, overrides = {}) {
  return { sampledAt, snapshot: { schemaVersion: 1, ...binding, features: available, ...overrides } };
}

function line(value) {
  return JSON.stringify(value) + '\n';
}

function sanitized(error) {
  assert.ok(error instanceof Error);
  assert.doesNotMatch(String(error), /private-stream-diagnostic/);
  assert.equal(error.cause, undefined);
  return true;
}

function fixture(t, hostChecks) {
  t.mock.timers.enable({ apis: ['Date', 'setTimeout'], now: epoch });
  let elapsed = 0;
  t.mock.method(performance, 'now', () => elapsed);
  const input = new PassThrough();
  const abort = new AbortController();
  const reader = createHostStream(input, binding, abort.signal, hostChecks);
  if (hostChecks === true) assert.equal(typeof reader.checks, "function");
  t.after(() => {
    reader.close();
    input.destroy();
  });

  return {
    input, abort, reader,
    write(value = sample(Date.now())) { input.write(line(value)); },
    advance(ms) {
      elapsed += ms;
      t.mock.timers.tick(ms);
    },
    async expectNoSample() {
      const rejection = assert.rejects(reader.take(), sanitized);
      t.mock.timers.tick(5_000);
      await rejection;
    },
  };
}

function detailedSample(screen, input, sampledAt = epoch) {
  const features = screen && input ? available : permissionRequired;
  return { ...sample(sampledAt, { features }), checks: { screen, input } };
}

for (const [screen, input] of [[true, true], [true, false], [false, true], [false, false]]) {
  test(`host checks map screen=${screen} and input=${input} independently`, async (t) => {
    const { reader, write } = fixture(t, true);
    const value = detailedSample(screen, input);
    write(value);
    assert.equal(reader.checks(value.snapshot.features), undefined);
    const features = await reader.take();
    assert.deepEqual(features, value.snapshot.features);
    assert.equal(reader.current(features), true);
    assert.equal(reader.checks(structuredClone(features)), undefined);
    const checks = reader.checks(features);
    assert.deepEqual(checks, {
      screen: screen ? 'granted' : 'unknown',
      input: input ? 'granted' : 'unknown',
    });
    assert.equal(Object.isFrozen(checks), true);
    assert.throws(() => { checks.screen = 'denied'; }, TypeError);
    assert.deepEqual(reader.checks(features), checks);
  });

  test(`host checks reject inconsistent core.host for screen=${screen} and input=${input}`, async (t) => {
    const { write, expectNoSample } = fixture(t, true);
    const value = detailedSample(screen, input);
    value.snapshot.features = screen && input ? permissionRequired : available;
    write(value);
    await expectNoSample();
  });
}

for (const [name, invalid] of [
  ['legacy envelope', (at) => sample(at)],
  ['nested checks', (at) => sample(at, { checks: { screen: true, input: true } })],
  ...[
    ['null', null],
    ['array', [true, true]],
    ['missing screen', { input: true }],
    ['missing input', { screen: true }],
    ['string screen', { screen: 'true', input: true }],
    ['numeric input', { screen: true, input: 1 }],
    ['extra check', { screen: true, input: true, extra: privateText }],
  ].map(([name, checks]) => [name, (at) => ({ ...sample(at), checks })]),
]) {
  test(`host checks reject ${name}, clear prior evidence and recover`, async (t) => {
    const { reader, write, expectNoSample } = fixture(t, true);
    write(detailedSample(true, true));
    const first = await reader.take();
    assert.deepEqual(reader.checks(first), { screen: 'granted', input: 'granted' });
    t.mock.timers.setTime(epoch + 1);
    write(invalid(epoch + 1));
    assert.equal(reader.current(first), false);
    assert.equal(reader.checks(first), undefined);
    await expectNoSample();
    write(detailedSample(false, true, Date.now()));
    const next = await reader.take();
    assert.deepEqual(next, permissionRequired);
    assert.deepEqual(reader.checks(next), { screen: 'unknown', input: 'granted' });
    assert.equal(reader.checks(first), undefined);
  });
}

test('host checks discard buffered evidence after a contaminated line', async (t) => {
  const { input, write, expectNoSample } = fixture(t, true);
  write(detailedSample(true, true));
  input.write(`{${privateText}\n`);
  await expectNoSample();
});

for (const [name, mode] of [['default', undefined], ['explicit legacy', false]]) {
  test(`host stream ${name} rejects detailed envelopes and never exposes checks`, async (t) => {
    const { reader, write, expectNoSample } = fixture(t, mode);
    write();
    const first = await reader.take();
    assert.equal(reader.current(first), true);
    assert.equal(reader.checks(first), undefined);
    t.mock.timers.setTime(epoch + 1);
    write(detailedSample(true, true, epoch + 1));
    assert.equal(reader.current(first), false);
    assert.equal(reader.checks(first), undefined);
    await expectNoSample();
    write();
    const next = await reader.take();
    assert.deepEqual(next, available);
    assert.equal(reader.checks(next), undefined);
  });
}

test('host checks invalidate a replaced result before take even when features match', async (t) => {
  const { reader, write } = fixture(t, true);
  write(detailedSample(true, false));
  const first = await reader.take();
  assert.deepEqual(reader.checks(first), { screen: 'granted', input: 'unknown' });
  t.mock.timers.setTime(epoch + 1);
  write(detailedSample(false, true, epoch + 1));
  assert.equal(reader.checks(first), undefined);
  const next = await reader.take();
  assert.deepEqual(next, first);
  assert.notEqual(next, first);
  assert.equal(reader.checks(first), undefined);
  assert.deepEqual(reader.checks(next), { screen: 'unknown', input: 'granted' });
});

test('host stream buffers split lines and keeps only the newest complete sample', async (t) => {
  const { input, reader, expectNoSample } = fixture(t);
  const pending = reader.take();
  const first = line(sample());
  input.write(first.slice(0, 14));
  const settled = t.mock.fn();
  void pending.then(settled, settled);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(settled.mock.callCount(), 0);
  input.write(first.slice(14));
  assert.deepEqual(await pending, available);

  const next = line(sample(epoch + 1, { features: permissionRequired }));
  t.mock.timers.setTime(epoch + 2);
  input.write(next + line(sample(epoch + 2)) + next.slice(0, 12));
  assert.deepEqual(await reader.take(), available);
  await expectNoSample();
});

test('host stream enforces the 4096-byte line limit and recovers after the delimiter', async (t) => {
  const { input, reader, write, expectNoSample } = fixture(t);
  const json = JSON.stringify(sample());
  input.write(json.padEnd(4096) + '\n');
  assert.deepEqual(await reader.take(), available);

  t.mock.timers.setTime(epoch + 2);
  write(sample(epoch + 1));
  const next = JSON.stringify(sample(epoch + 2));
  input.write(next.padEnd(4097) + '\n');
  await expectNoSample();

  // A valid JSON suffix cannot be parsed as a new line after an oversized prefix.
  input.write(' '.repeat(4097));
  write();
  await expectNoSample();
  write();
  assert.deepEqual(await reader.take(), available);
});

const invalidSamples = [
  ['envelope', () => ({ ...sample(), extra: privateText })],
  ['schema version', () => sample(epoch, { schemaVersion: 2 })],
  ['snapshot fields', () => sample(epoch, { extra: privateText })],
  ['installation', () => sample(epoch, { id: privateText })],
  ['generation', () => sample(epoch, { generation: 2 })],
  ['OS', () => sample(epoch, { os: 'linux' })],
  ['version', () => sample(epoch, { version: '1.2.4' })],
  ['profile', () => sample(epoch, { features: { ...available, profile: 'controller' } })],
  ['module set', () => sample(epoch, {
    features: { ...available, modules: { ...available.modules, terminal: 'available' } },
  })],
  ['module status', () => sample(epoch, {
    features: { profile: 'full', modules: { 'core.host': 'not-applicable' } },
  })],
  ['zero timestamp', () => sample(0)],
  ['fractional timestamp', () => sample(epoch - 0.5)],
  ['unsafe timestamp', () => sample(Number.MAX_SAFE_INTEGER + 1)],
  ['future timestamp', () => sample(epoch + 2)],
  ['stale timestamp at receipt', () => sample(epoch + 1 - 45_000)],
];

for (const [name, invalid] of invalidSamples) {
  test(`host stream rejects invalid ${name} and drops the buffered sample`, async (t) => {
    const { reader, write, expectNoSample } = fixture(t);
    write();
    t.mock.timers.setTime(epoch + 1);
    const value = invalid();
    if (value.sampledAt === epoch) value.sampledAt = epoch + 1;
    write(value);
    await expectNoSample();
    write(sample(Date.now(), { features: permissionRequired }));
    assert.deepEqual(await reader.take(), permissionRequired);
  });
}

test('host stream rejects equal and older timestamps after a sample is consumed', async (t) => {
  const { reader, write, expectNoSample } = fixture(t);
  write();
  assert.deepEqual(await reader.take(), available);
  for (const sampledAt of [epoch, epoch - 1]) {
    write(sample(sampledAt));
    await expectNoSample();
  }
  write(sample(Date.now(), { features: permissionRequired }));
  assert.deepEqual(await reader.take(), permissionRequired);
});

test('host stream discards malformed lines and invalidates the last result', async (t) => {
  const { input, reader, write, expectNoSample } = fixture(t);
  write();
  const features = await reader.take();
  input.write(`{${privateText}\n`);
  assert.equal(reader.current(features), false);
  await expectNoSample();
});

test('host stream current requires the exact last result and is invalidated by a newer sample', async (t) => {
  const { reader, write } = fixture(t);
  write();
  const first = await reader.take();
  assert.equal(reader.current(first), true);
  assert.equal(reader.current(structuredClone(first)), false);
  t.mock.timers.setTime(epoch + 1);
  write(sample(epoch + 1, { features: permissionRequired }));
  assert.equal(reader.current(first), false);
  const next = await reader.take();
  assert.deepEqual(next, permissionRequired);
  assert.equal(reader.current(first), false);
  assert.equal(reader.current(next), true);
});

for (const [name, expire] of [
  ['wall age', (t) => t.mock.timers.setTime(epoch + 45_000)],
  ['monotonic age', (t, advance) => {
    advance(45_000);
    t.mock.timers.setTime(epoch + 1);
  }],
  ['wall clock rollback', (t) => t.mock.timers.setTime(epoch - 1)],
]) {
  test(`host checks expire taken evidence on ${name}`, async (t) => {
    const { reader, write, advance } = fixture(t, true);
    write(detailedSample(true, false));
    const features = await reader.take();
    assert.deepEqual(reader.checks(features), { screen: 'granted', input: 'unknown' });
    expire(t, advance);
    assert.equal(reader.checks(features), undefined);
  });

  test(`host stream current rechecks ${name}`, async (t) => {
    const { reader, write, advance, expectNoSample } = fixture(t);
    write();
    const first = await reader.take();
    assert.equal(reader.current(first), true);

    // Check current before writing any newer sample that would itself invalidate it.
    expire(t, advance);
    assert.equal(reader.current(first), false);
    await expectNoSample();
  });

  test(`host stream drops a buffered sample on ${name}`, async (t) => {
    const { write, advance, expectNoSample } = fixture(t);
    write();
    expire(t, advance);
    await expectNoSample();
  });
}

test('host stream waits for evidence and rejects at the five-second deadline', async (t) => {
  const { reader, write, advance } = fixture(t);
  let rejected = false;
  const rejection = assert.rejects(reader.take(), sanitized).then(() => { rejected = true; });
  advance(4_999);
  await new Promise((resolve) => setImmediate(resolve));
  assert.equal(rejected, false);
  advance(1);
  await rejection;
  assert.equal(reader.ended, false);
  write();
  assert.deepEqual(await reader.take(), available);
});

async function checkDestroyGap({ input, reader, abort }, check) {
  const failure = new Error(privateText);
  const closed = new Promise((resolve) => input.once('close', resolve));
  let delivered;
  let guarded;
  // Catch the deferred error even on RED, without masking premature listener removal.
  input.prependOnceListener('error', (error) => {
    delivered = error;
    guarded = input.listenerCount('error') > 0;
  });
  input.destroy(failure);
  try {
    assert.equal(input.destroyed, true);
    assert.equal(delivered, undefined);
    await check();
  } finally {
    await closed;
  }
  assert.equal(delivered, failure);
  assert.equal(guarded, true);
  assert.equal(reader.ended, true);
  assert.equal(reader.signal.aborted, true);
  for (const event of events) assert.equal(input.listenerCount(event), 0, event);
  assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
}

test('host stream take rejects buffered evidence before destroy(error) emits error', async (t) => {
  const stream = fixture(t);
  stream.write();
  await checkDestroyGap(stream, () => assert.rejects(stream.reader.take(), sanitized));
});

test('host stream current invalidates taken evidence before destroy(error) emits error', async (t) => {
  const stream = fixture(t);
  stream.write();
  const features = await stream.reader.take();
  assert.equal(stream.reader.current(features), true);
  await checkDestroyGap(stream, () => assert.equal(stream.reader.current(features), false));
});

for (const [name, stop] of [
  ['EOF', ({ input }) => input.emit('end')],
  ['input close', ({ input }) => input.emit('close')],
  ['input error', ({ input }) => input.emit('error', new Error(privateText))],
  ['abort', ({ abort }) => abort.abort(new Error(privateText))],
  ['explicit close', ({ reader }) => reader.close()],
]) {
  test(`host checks invalidate taken evidence on ${name}`, async (t) => {
    const stream = fixture(t, true);
    stream.write(detailedSample(false, true));
    const features = await stream.reader.take();
    assert.deepEqual(stream.reader.checks(features), { screen: 'unknown', input: 'granted' });
    stop(stream);
    assert.equal(stream.reader.checks(features), undefined);
    assert.equal(stream.reader.ended, true);
    await assert.rejects(stream.reader.take(), sanitized);
  });

  test(`host stream ${name} releases a pending take and detaches listeners`, async (t) => {
    const stream = fixture(t);
    const { input, abort, reader, write } = stream;
    const schedule = t.mock.method(globalThis, 'setTimeout');
    const cancel = t.mock.method(globalThis, 'clearTimeout');
    write();
    const features = await reader.take();
    assert.equal(reader.current(features), true);
    const rejection = assert.rejects(reader.take(), sanitized);
    const timer = schedule.mock.calls.at(-1)?.result;
    assert.ok(timer);
    stop(stream);
    await rejection;
    assert.ok(cancel.mock.calls.some(({ arguments: args }) => args[0] === timer));
    assert.equal(reader.ended, true);
    assert.equal(reader.current(features), false);
    await assert.rejects(reader.take(), sanitized);
    reader.close();
    reader.close();
    for (const event of events) assert.equal(input.listenerCount(event), 0, event);
    assert.equal(getEventListeners(abort.signal, 'abort').length, 0);
    assert.equal(input.isPaused(), true);
  });

  test(`host stream ${name} discards buffered evidence`, async (t) => {
    const stream = fixture(t);
    stream.write();
    stop(stream);
    assert.equal(stream.reader.ended, true);
    await assert.rejects(stream.reader.take(), sanitized);
  });
}
