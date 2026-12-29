import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { on } from 'node:events';
import { fileURLToPath } from 'node:url';
import { openWindowsReporterState, runWindowsReporter } from './windows-reporter.mjs';

const timeoutMs = 10_000;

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

async function runChild(path) {
  const messages = on(process, 'message', { close: ['disconnect'] });
  const task = await receive(messages);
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
    await messages.return();
    if (process.connected) process.disconnect();
  }
}

export function startReporter(path) {
  const child = fork(fileURLToPath(import.meta.url), [path], { env: {}, execArgv: [] });
  const messages = on(child, 'message', { close: ['close'] });
  const timer = setTimeout(() => child.kill('SIGKILL'), timeoutMs);
  const closed = new Promise(resolve => {
    child.once('close', (code, signal) => {
      clearTimeout(timer);
      resolve({ code, signal });
    });
  });
  return {
    pid: child.pid,
    start: task => send(child, task),
    next: () => receive(messages),
    reply: (type, value) => send(child, { type, value }),
    stop: signal => child.kill(signal),
    closed,
    async dispose() {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
      await closed;
      await messages.return();
    },
  };
}

if (process.send && process.argv[1] === fileURLToPath(import.meta.url)) {
  await runChild(process.argv[2]);
}
