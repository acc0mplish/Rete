import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

const testFile = fileURLToPath(import.meta.url);
const childMode = '--reporter-child';
const timeoutMs = 10_000;

function report(ownership, { binding, revision, candidate, operationId, sequence }, send) {
  const expiresAt = new Date(Date.now() + 40_000).toISOString();
  return runWindowsReporter({
    ownership, binding, revision, candidate,
    url: new URL('https://127.0.0.1/api/management/reports'), tls: {},
    body: { id: binding.id, generation: binding.generation, os: 'windows',
      version: '0.0.0-synthetic', sequence },
    signal: AbortSignal.timeout(timeoutMs),
    async lease(_url, _tls, request) {
      return { state: request.action === 'claim' ? 'leased' : 'started',
        operationId, attempt: 1, expiresAt };
    },
    persistSequence() {},
    send,
  });
}

async function runChild(path) {
  const ownership = openWindowsReporterState(path);
  try {
    const start = once(process, 'message');
    process.send({ type: 'ready' });
    const [task] = await start;
    const result = await report(ownership, task, async (_url, _tls, payload) => {
      const finish = once(process, 'message');
      process.send({ type: 'callback', id: payload.id, sequence: payload.sequence });
      const [message, sendHandle] = await finish;
      assert.equal(message, 'finish');
      assert.equal(sendHandle, undefined);
    });
    process.send({ type: 'result', result });
  } finally {
    ownership.close();
    process.disconnect();
  }
}

function startChild(path) {
  const child = fork(testFile, [childMode, path], { execArgv: [], env: {} });
  let error;
  child.on('error', failure => { error = failure; });
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => resolve({ code, signal, error }));
  });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  child.once('close', () => clearTimeout(timer));
  const receive = () => Promise.race([
    once(child, 'message').then(([message]) => message),
    closed.then(({ code, signal, error }) => {
      throw error ?? new Error(`Reporter child closed before sending a message (${code}, ${signal})`);
    }),
  ]);
  return { child, closed, receive, ready: receive() };
}

function configureOwner(path, binding, previous, candidate) {
  const ownership = openWindowsReporterState(path);
  try {
    const revision = ownership.setOwner(binding, previous, candidate);
    assert.ok(revision);
    return revision;
  } finally {
    ownership.close();
  }
}

function assertStoredResult(path, task, sequence) {
  const db = new DatabaseSync(path, { readOnly: true });
  try {
    const rows = db.prepare(
      'SELECT installation, binding, operation, sequence FROM windows_reporter_result',
    ).all();
    const { installation, organizationId, id, generation, scope } = task.binding;
    assert.deepEqual(rows.map(row => ({ ...row })), [{
      installation, binding: JSON.stringify([organizationId, id, generation, scope]),
      operation: task.operationId, sequence,
    }]);
  } finally {
    db.close();
  }
}

async function raceReporters(scope, competingRole) {
  const directory = await mkdtemp(join(tmpdir(), 'rete-windows-e2e-'));
  const path = join(directory, 'reporter.sqlite');
  const children = [];
  try {
    const binding = {
      installation: randomUUID(), organizationId: 'synthetic-org',
      id: 'synthetic-device', generation: 1, scope,
    };
    const owner = { role: scope === 'system' ? 'service' : 'tray', instance: randomUUID() };
    const revision = configureOwner(path, binding, null, owner);
    const task = { binding, revision, operationId: randomUUID() };
    const peer = competingRole ? { role: competingRole, instance: randomUUID() } : owner;
    const candidates = [owner, peer];
    for (const index of candidates.keys()) {
      const worker = startChild(path);
      children[index] = worker;
      // A sibling may fail to spawn before Promise.all attaches to both.
      worker.ready.catch(() => {});
    }
    assert.deepEqual(await Promise.all(children.map(worker => worker.ready)),
      [{ type: 'ready' }, { type: 'ready' }]);

    const claims = children.map(worker => worker.receive());
    for (const [index, worker] of children.entries()) {
      worker.child.send({ ...task, candidate: candidates[index], sequence: index + 1 });
    }
    // Keep the winning run active until the peer has attempted its claim.
    const messages = await Promise.all(claims);
    const winnerIndex = messages.findIndex(message => message.type === 'callback');
    assert.ok(winnerIndex >= 0);
    const sequence = winnerIndex + 1;
    if (competingRole) assert.equal(winnerIndex, 0);
    assert.deepEqual(messages[winnerIndex], { type: 'callback', id: binding.id, sequence });
    assert.deepEqual(messages[1 - winnerIndex], { type: 'result', result: { state: 'standby' } });

    const winner = children[winnerIndex];
    const completed = winner.receive();
    winner.child.send('finish');
    assert.deepEqual(await completed, { type: 'result', result: { state: 'accepted' } });
    for (const worker of children) {
      assert.deepEqual(await worker.closed, { code: 0, signal: null, error: undefined });
    }

    const restarted = { ...owner, instance: randomUUID() };
    const restartedRevision = configureOwner(path, binding, revision, restarted);
    const reopened = openWindowsReporterState(path);
    try {
      assert.deepEqual(await report(reopened, {
        ...task, revision: restartedRevision, candidate: restarted, sequence: 3,
      }, () => assert.fail('Committed task called send after restart')), { state: 'duplicate' });
    } finally {
      reopened.close();
    }
    assertStoredResult(path, task, sequence);
  } finally {
    for (const { child } of children) {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }
    await Promise.all(children.map(worker => worker.closed));
    await rm(directory, { recursive: true, force: true });
  }
}

if (process.argv[2] === childMode) {
  await runChild(process.argv[3]);
} else {
  test('system scope permits only service across concurrent reporter processes',
    () => raceReporters('system', 'tray'));
  test('user scope permits one run across two processes sharing the tray owner',
    () => raceReporters('user'));
}
