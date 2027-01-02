import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

const timeoutMs = 10_000;
// Test-only startup/idling budget: forked workers may cold-start while other
// test children are starting. Cleared when the active run starts or the child closes.
const startupTimeoutMs = 90_000;

export function reporterBody({ id, generation }, sequence) {
  return { id, generation, sequence, os: 'windows', version: '1.0.0' };
}

function send(peer, message) {
  return new Promise((resolve, reject) => {
    peer.send(message, error => error ? reject(error) : resolve());
  });
}

async function receive(messages) {
  const { done, value } = await messages.next();
  assert.equal(done, false, 'Reporter IPC closed before the expected message');
  return value[0];
}

async function closeMessages(messages) {
  try {
    await messages.return();
  } catch {
    // The IPC channel may already be gone during startup cleanup.
  }
}

async function runChild(path) {
  const messages = on(process, 'message', { close: ['disconnect'] });
  // Explicit first IPC message after module imports. Standby workers are prewarmed
  // on this handshake before they receive their first task.
  if (!process.connected) {
    await closeMessages(messages);
    return;
  }
  try {
    await send(process, { type: 'ready' });
  } catch {
    await closeMessages(messages);
    return;
  }
  const startup = await messages.next();
  if (startup.done) {
    // A parent disconnect before startup receives a task is a clean early close.
    await closeMessages(messages);
    return;
  }
  const task = startup.value[0];
  const ownership = openWindowsReporterState(path);
  async function exchange(type, body, signal) {
    signal.throwIfAborted();
    await send(process, { type, body });
    const reply = await receive(messages);
    signal.throwIfAborted();
    assert.equal(reply.type, type);
    return reply.value;
  }

  try {
    const { binding, revision, candidate, sequence } = task;
    // Active-run budget only: this existing child timeout stays unchanged at 10s.
    const signal = AbortSignal.timeout(timeoutMs);
    const result = await runWindowsReporter({
      ownership, binding, revision, candidate,
      url: new URL('https://127.0.0.1/api/management/reports'), tls: {},
      body: reporterBody(binding, sequence), signal,
      lease: (_url, _tls, body, deadline) => exchange('lease', body, deadline),
      persistSequence: () => exchange('reserve', sequence, signal),
      send: (_url, _tls, body, deadline) => exchange('report', body, deadline),
    });
    await send(process, { type: 'result', result });
  } finally {
    ownership.close();
    await closeMessages(messages);
    if (process.connected) process.disconnect();
  }
}

export function startReporter(path) {
  const child = fork(fileURLToPath(import.meta.url), [path], { env: {}, execArgv: [] });
  // Standard async iterator: surfaces child 'error' events instead of losing them
  // and finishes in order on close. Only the first message is the ready handshake.
  const messages = on(child, 'message', { close: ['close'] });
  let readyReceived = false;
  let closed = false;
  let activeTimer = null;
  // Startup/idling watchdog: covers cold module load and waiting for a first task.
  // It is cleared only when an active run starts or the child closes.
  const startupTimer = setTimeout(() => child.kill('SIGKILL'), startupTimeoutMs);
  let startPromise = null;

  const ready = (async () => {
    const message = await receive(messages);
    assert.deepEqual(message, { type: 'ready' });
    readyReceived = true;
  })();
  // Early failure (spawn, close, disconnect, bad first message) may happen before
  // any caller awaits readiness. Keep `ready` itself rejecting.
  ready.catch(() => {});

  child.once('disconnect', () => {
    if (readyReceived || closed) return;
    if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
  });

  const closedPromise = new Promise(resolve => {
    child.once('close', (code, signal) => {
      closed = true;
      clearTimeout(startupTimer);
      if (activeTimer) clearTimeout(activeTimer);
      resolve({ code, signal });
    });
  });

  function start(task) {
    if (startPromise) return startPromise;
    startPromise = (async () => {
      await ready;
      if (closed || !child.connected) throw new Error('Reporter IPC closed before start');
      // Active-run budget: clear the startup/idling watchdog and arm the existing
      // 10s hard watchdog only now, once the child is ready to receive its task.
      clearTimeout(startupTimer);
      activeTimer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
      await send(child, task);
    })();
    startPromise.catch(() => {});
    return startPromise;
  }

  return {
    pid: child.pid,
    ready,
    start,
    next: () => receive(messages),
    reply: (type, value) => send(child, { type, value }),
    stop: signal => child.kill(signal),
    closed: closedPromise,
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closedPromise;
    },
  };
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  await runChild(process.argv[2]);
}
