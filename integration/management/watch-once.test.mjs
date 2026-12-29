import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, readdir, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { rootCertificates } from 'node:tls';
import { parseArgs, runReporter } from './report.mjs';
import { openWatchJournal } from './watch-journal.mjs';
import { runWatchOnce } from './watch-once.mjs';

const watch = { once: true, watchOnce: true };
const posix = { skip: process.platform === 'win32' };
const unexpected = () => assert.fail('Unexpected call');

async function fixture(t) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-watch-once-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const cert = join(directory, 'cert.pem');
  await writeFile(cert, rootCertificates[0], { mode: 0o600 });
  const config = {
    endpoint: 'https://127.0.0.1:9444/api/management/reports',
    ca: cert, cert, key: cert, state: join(directory, 'state.json'),
    id: 'pc1', generation: 1,
  };
  let ordinaryBody;
  const init = () => runReporter(config, {
    once: true, init: true, lease: unexpected,
    send: async (_url, _tls, body) => { ordinaryBody = body; },
  });
  const state = () => readFile(config.state, 'utf8');
  const sequence = async () => JSON.parse(await state()).sequence;
  const phases = async (operationId) => {
    const journal = await readFile(config.state + '.watch-' + operationId + '.jsonl', 'utf8');
    return journal.trimEnd().split('\n').map((line) => JSON.parse(line).phase);
  };
  return { config, init, state, sequence, phases, directory, ordinaryBody: () => ordinaryBody };
}

function offer(operationId = randomUUID(), attempt = 1) {
  return { operationId, attempt, expiresAt: new Date(Date.now() + 30_000).toISOString() };
}

test('watch flag is standalone and preserves ordinary flag results', () => {
  assert.deepEqual(parseArgs(['config', '--watch-once']), { config: 'config', ...watch, init: false });
  assert.deepEqual(parseArgs(['config', '--once']), { config: 'config', once: true, init: false });
  assert.deepEqual(parseArgs(['config', '--check']), { config: 'config', once: false, init: false, check: true });
  for (const flag of ['--once', '--init', '--check', '--foreground', '--watch-once', '--unknown']) {
    assert.throws(() => parseArgs(['config', '--watch-once', flag]));
  }
});

test('watch requires initialized, matching state and explicit single execution', posix, async (t) => {
  const { config, init, sequence } = await fixture(t);
  const options = { ...watch, lease: unexpected, send: unexpected };
  await assert.rejects(runReporter(config, options), { code: 'ENOENT' });
  await init();
  await assert.rejects(runReporter({ ...config, generation: 2 }, options), /installation binding/);
  await assert.rejects(runReporter(config, { ...options, once: false }));
  await assert.rejects(runReporter(config, { ...options, init: true }));
  assert.equal(await sequence(), 1);
});

test('idle claim leaves initialized state byte-for-byte intact', posix, async (t) => {
  const { config, init, state, directory } = await fixture(t);
  await init();
  const before = await state();
  const files = (await readdir(directory)).sort();
  let claims = 0;
  assert.deepEqual(await runReporter(config, {
    ...watch, send: unexpected, journal: unexpected,
    lease: async (_url, _tls, body) => {
      claims++;
      assert.equal(body.action, 'claim');
      assert.equal(body.sequence, 2);
      return { state: 'idle' };
    },
  }), { state: 'idle' });
  assert.equal(claims, 1);
  assert.equal(await state(), before);
  assert.deepEqual((await readdir(directory)).sort(), files);
});

test('watch persists each phase and sends exactly the ordinary report under the shared lock', posix, async (t) => {
  const { config, init, sequence, phases, ordinaryBody } = await fixture(t);
  await init();
  const leased = offer();
  const events = [];
  let claim;
  assert.deepEqual(await runReporter(config, {
    ...watch,
    journal: async (path, record) => {
      events.push('journal');
      assert.equal(path, config.state);
      assert.deepEqual(record, {
        ...leased, id: config.id, generation: config.generation, sequence: 2, requestId: claim.requestId,
      });
      assert.equal(await sequence(), 1);
      return openWatchJournal(path, record);
    },
    lease: async (url, tls, body, signal) => {
      events.push(body.action);
      assert.equal(url.href, config.endpoint);
      assert.equal(tls.cert.toString(), rootCertificates[0]);
      assert.equal(signal.aborted, false);
      if (body.action === 'claim') {
        claim = body;
        assert.deepEqual(body, {
          action: 'claim', id: config.id, generation: config.generation, sequence: 2, requestId: body.requestId,
        });
        assert.match(body.requestId, /^[a-f0-9]{8}-[a-f0-9]{4}-4[a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/);
        await assert.rejects(runReporter(config, { once: true, send: unexpected }), /already running/);
        return { state: 'leased', ...leased };
      }
      assert.deepEqual(body, { ...claim, action: 'start', operationId: leased.operationId, attempt: leased.attempt });
      assert.equal(await sequence(), 2);
      assert.deepEqual(await phases(leased.operationId), ['starting']);
      return { state: 'started', ...leased };
    },
    send: async (url, tls, body, signal) => {
      events.push('report');
      assert.equal(url.href, config.endpoint);
      assert.equal(tls.cert.toString(), rootCertificates[0]);
      assert.deepEqual(body, { ...ordinaryBody(), sequence: 2 });
      assert.equal(signal.aborted, false);
      assert.deepEqual(await phases(leased.operationId), ['starting', 'sending']);
    },
  }), { state: 'accepted' });
  assert.deepEqual(events, ['claim', 'journal', 'start', 'report']);
  assert.deepEqual(await phases(leased.operationId), ['starting', 'sending', 'accepted']);
  await runReporter(config, {
    once: true, lease: unexpected,
    send: async (_url, _tls, body) => assert.deepEqual(body, { ...ordinaryBody(), sequence: 3 }),
  });
});

test('invalid lease deadlines and unconfirmed start never send a report', posix, async (t) => {
  const { config, init, sequence, phases } = await fixture(t);
  await init();
  for (const offset of [-1_000, 120_000]) {
    const leased = { ...offer(), expiresAt: new Date(Date.now() + offset).toISOString() };
    await assert.rejects(runReporter(config, {
      ...watch, send: unexpected, journal: unexpected,
      lease: async () => ({ state: 'leased', ...leased }),
    }), /deadline/);
    assert.equal(await sequence(), 1);
  }

  for (const invalidStart of [
    () => ({ state: 'idle' }),
    () => ({ operationId: randomUUID() }),
    () => ({ attempt: 2 }),
    (lease) => ({ expiresAt: new Date(Date.parse(lease.expiresAt) - 1).toISOString() }),
  ]) {
    const leased = offer();
    await assert.rejects(runReporter(config, {
      ...watch, send: unexpected,
      lease: async (_url, _tls, body) => body.action === 'claim'
        ? { state: 'leased', ...leased }
        : { state: 'started', ...leased, ...invalidStart(leased) },
    }), /start unconfirmed/);
    assert.deepEqual(await phases(leased.operationId), ['starting']);
  }
  assert.equal(await sequence(), 5);
});

for (const boundary of [
  {
    name: 'wall clock moves backward immediately before start',
    expireAt: 'persist',
    events: ['claim', 'persist', 'close'],
    phases: ['starting'],
  },
  {
    name: 'monotonic clock reaches the deadline during the sending record',
    expireAt: 'sending',
    events: ['claim', 'persist', 'start', 'sending', 'close'],
    phases: ['starting', 'sending'],
  },
  {
    name: 'monotonic clock exceeds the deadline after the report is sent',
    expireAt: 'report',
    events: ['claim', 'persist', 'start', 'sending', 'report', 'close'],
    phases: ['starting', 'sending'],
  },
]) {
  test('watch expires when the ' + boundary.name, posix, async (t) => {
    const { config, phases } = await fixture(t);
    const initialWall = Date.UTC(2026, 0, 1);
    const initialMonotonic = 500;
    let wall = initialWall;
    let monotonic = initialMonotonic;
    t.mock.method(Date, 'now', () => wall);
    t.mock.method(performance, 'now', () => monotonic);
    const timer = new AbortController();
    const timeout = t.mock.method(AbortSignal, 'timeout', () => timer.signal);
    const leased = offer();
    const remaining = Date.parse(leased.expiresAt) - initialWall;
    const events = [];

    await assert.rejects(runWatchOnce({
      url: new URL(config.endpoint),
      tls: {},
      body: { id: config.id, generation: config.generation, sequence: 2 },
      state: config.state,
      signal: new AbortController().signal,
      lease: async (_url, _tls, body) => {
        events.push(body.action);
        return { state: body.action === 'claim' ? 'leased' : 'started', ...leased };
      },
      journal: async (path, record) => {
        const journal = await openWatchJournal(path, record);
        if (boundary.expireAt === 'persist') wall = initialWall + 2;
        return {
          async append(phase) {
            events.push(phase);
            await journal.append(phase);
            if (phase === 'sending' && boundary.expireAt === 'sending') {
              monotonic = initialMonotonic + remaining;
            }
          },
          async close() {
            await journal.close();
            events.push('close');
          },
        };
      },
      persistSequence: async () => {
        events.push('persist');
        if (boundary.expireAt === 'persist') wall = initialWall + 1;
      },
      send: async () => {
        events.push('report');
        if (boundary.expireAt === 'report') monotonic = initialMonotonic + remaining + 1;
      },
    }), { name: 'Error', message: 'Report lease expired' });

    assert.deepEqual(timeout.mock.calls.map(call => call.arguments), [[remaining]]);
    assert.equal(timer.signal.aborted, false);
    assert.deepEqual(events, boundary.events);
    assert.deepEqual(await phases(leased.operationId), boundary.phases);
  });
}

for (const boundary of [
  { name: 'starting persisted', phase: 'starting', sequence: 1, starts: 0, sends: 0 },
  { name: 'sequence saved and start cancelled', phase: 'starting', sequence: 2, starts: 1, sends: 0 },
  { name: 'start ACK lost', phase: 'starting', sequence: 2, starts: 1, sends: 0 },
  { name: 'sending persisted and cancelled', phase: 'sending', sequence: 2, starts: 1, sends: 0 },
  { name: 'report ACK lost', phase: 'sending', sequence: 2, starts: 1, sends: 1 },
  { name: 'accepted record failed', phase: 'sending', sequence: 2, starts: 1, sends: 1 },
]) {
  test('restart blocks the same operation after ' + boundary.name, posix, async (t) => {
    const { config, init, sequence, phases } = await fixture(t);
    await init();
    const leased = offer();
    const controller = new AbortController();
    const fault = new Error(boundary.name);
    let starts = 0;
    let sends = 0;
    await assert.rejects(runReporter(config, {
      ...watch, signal: controller.signal,
      journal: async (path, record) => {
        const journal = await openWatchJournal(path, record);
        if (boundary.name === 'starting persisted') controller.abort(fault);
        return {
          close: () => journal.close(),
          async append(phase) {
            if (phase === 'accepted' && boundary.name === 'accepted record failed') throw fault;
            await journal.append(phase);
            if (phase === 'sending' && boundary.name === 'sending persisted and cancelled') controller.abort(fault);
          },
        };
      },
      lease: async (_url, _tls, body, signal) => {
        if (body.action === 'claim') return { state: 'leased', ...leased };
        starts++;
        assert.equal(await sequence(), 2);
        if (boundary.name === 'sequence saved and start cancelled') {
          controller.abort(fault);
          assert.equal(signal.aborted, true);
        }
        if (boundary.name === 'start ACK lost') throw fault;
        return { state: 'started', ...leased };
      },
      send: async () => {
        sends++;
        if (boundary.name === 'report ACK lost') throw fault;
      },
    }), (error) => error === fault);
    assert.equal(starts, boundary.starts);
    assert.equal(sends, boundary.sends);
    const expectedPhases = boundary.phase === 'starting' ? ['starting'] : ['starting', 'sending'];
    assert.deepEqual(await phases(leased.operationId), expectedPhases);
    assert.equal(await sequence(), boundary.sequence);

    const next = boundary.sequence + 1;
    let claims = 0;
    await assert.rejects(runReporter(config, {
      ...watch, send: unexpected,
      lease: async (_url, _tls, body) => {
        assert.equal(body.action, 'claim');
        assert.equal(body.sequence, next);
        claims++;
        return { state: 'leased', ...offer(leased.operationId, 2) };
      },
    }), { code: 'EEXIST' });
    assert.equal(claims, 1);
    assert.equal(await sequence(), boundary.sequence);
    assert.deepEqual(await phases(leased.operationId), expectedPhases);

    // A distinct work item can use the next actual local sequence after recovery.
    const fresh = offer();
    const actions = [];
    assert.deepEqual(await runReporter(config, {
      ...watch,
      lease: async (_url, _tls, body) => {
        actions.push(body.action);
        assert.equal(body.sequence, next);
        return { state: body.action === 'claim' ? 'leased' : 'started', ...fresh };
      },
      send: async (_url, _tls, body) => {
        actions.push('report');
        assert.equal(body.sequence, next);
      },
    }), { state: 'accepted' });
    assert.deepEqual(actions, ['claim', 'start', 'report']);
    assert.equal(await sequence(), next);
  });
}
