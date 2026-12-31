// Parent-side bridge for the streaming ticket-quality monitor (#166).
//
// Spawns the trusted local Node CLI (publish-ticket-quality.mjs --stream) with
// a dedicated stdin pipe and feeds it LF-delimited JSON lines produced by
// createTicketQualityMonitor. One child process serves one actor scope only.
// No telemetry values are logged or exposed; only a completion boolean is
// returned.

import { spawn } from 'node:child_process';
import { fileURLToPath } from 'node:url';
import { createTicketQualityMonitor } from '../../../client/src/lib/ticket-quality-monitor.ts';

const CLI_PATH = fileURLToPath(new URL('../publish-ticket-quality.mjs', import.meta.url));
const MAX_LINE_BYTES = 16384;
const MAX_QUEUED_LINES = 4;
const MAX_QUEUED_BYTES = MAX_LINE_BYTES * MAX_QUEUED_LINES;

function validIdentifier(value) {
  return typeof value === 'string' && value.length > 0;
}

function captureScope(scope) {
  if (scope === null || typeof scope !== 'object') return null;
  const { ticketId, version, ownerId, site, sessionId } = scope;
  if (!validIdentifier(ticketId) || !validIdentifier(ownerId)
    || !validIdentifier(site) || !validIdentifier(sessionId)) return null;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null;
  return { ticketId, version, ownerId, site, sessionId };
}

function encodeLine(payload) {
  try {
    const line = Buffer.from(`${JSON.stringify(payload)}\n`, 'utf8');
    return line.length <= MAX_LINE_BYTES ? line : null;
  } catch {
    return null;
  }
}

export function attachQualityChild({ session, authority, scope, dbPath } = {}) {
  let settle;
  let settled = false;
  const done = new Promise((resolve) => { settle = resolve; });
  const finish = (value) => {
    if (settled) return;
    settled = true;
    settle(value);
  };

  const fields = captureScope(scope);
  if (fields === null || typeof dbPath !== 'string' || dbPath.length === 0) {
    finish(false);
    return { dispose() {}, done };
  }

  const args = [
    CLI_PATH,
    '--stream',
    dbPath,
    fields.site,
    fields.ownerId,
    fields.ticketId,
    String(fields.version),
    fields.sessionId,
  ];
  let child;
  try {
    child = spawn(process.execPath, args, { shell: false, stdio: ['pipe', 'ignore', 'ignore'] });
  } catch {
    finish(false);
    return { dispose() {}, done };
  }

  const stdin = child.stdin;
  const queue = [];
  let queuedBytes = 0;
  let writing = false;
  let open = true; // Accepting new publish/withdraw lines.
  let failed = false;
  let disposed = false;
  let ending = false; // stdin.end() has been requested.
  let stoppingMonitor = false;
  let monitor = null;
  let creating = false;
  let retired = false;

  const endInput = () => {
    if (ending) return;
    ending = true;
    if (!stdin || stdin.destroyed || stdin.writableEnded) return;
    try {
      stdin.end();
    } catch {
      // Pipe already gone.
    }
  };

  const stopMonitor = () => {
    if (monitor === null || stoppingMonitor) return;
    stoppingMonitor = true;
    const current = monitor;
    monitor = null;
    try {
      current.dispose();
    } catch {
      // Teardown is best effort.
    }
    stoppingMonitor = false;
  };

  const failClosed = () => {
    if (failed) return;
    failed = true;
    open = false;
    queue.length = 0;
    queuedBytes = 0;
    endInput();
    stopMonitor();
  };

  const writeLine = (line) => {
    if (!stdin || stdin.destroyed || stdin.writableEnded) {
      failClosed();
      return;
    }
    writing = true;
    let handled = false;
    const complete = (error) => {
      if (handled) return;
      handled = true;
      writing = false;
      if (error) {
        failClosed();
        return;
      }
      pump();
    };
    try {
      stdin.write(line, complete);
    } catch {
      writing = false;
      failClosed();
    }
  };

  const pump = () => {
    if (failed || writing) return;
    if (queue.length > 0) {
      const next = queue.shift();
      queuedBytes -= next.length;
      writeLine(next);
      return;
    }
    // Disposed and drained: signal EOF so the CLI clears and exits.
    if (!open) endInput();
  };

  const enqueue = (line) => {
    if (!open || failed) return false;
    if (line === null) {
      failClosed();
      return false;
    }
    if (queue.length >= MAX_QUEUED_LINES || queuedBytes + line.length > MAX_QUEUED_BYTES) {
      // Overwhelmed: stop accepting, drop pending work, and end the stream.
      failClosed();
      return false;
    }
    queue.push(line);
    queuedBytes += line.length;
    pump();
    return !failed;
  };

  const publisher = {
    publish(entry) {
      if (!open || failed) return false;
      return enqueue(encodeLine([entry]));
    },
    withdraw() {
      if (!open || failed) return false;
      return enqueue(encodeLine([]));
    },
  };

  const dispose = () => {
    if (disposed) return;
    disposed = true;
    // Monitor teardown may synchronously withdraw; keep the queue open until
    // that final [] line has been accepted.
    stopMonitor();
    open = false;
    if (failed) {
      endInput();
      return;
    }
    pump();
  };

  child.on('error', () => {
    failClosed();
    finish(false);
  });
  if (stdin) {
    stdin.on('error', () => {
      failClosed();
    });
  }
  child.on('close', (code, signal) => {
    open = false;
    const clean = ending && !failed;
    if (!ending) {
      // Child ended before teardown: treat as an unexpected stream loss.
      failed = true;
      queue.length = 0;
      queuedBytes = 0;
      ending = true;
      stopMonitor();
    }
    finish(clean && code === 0 && signal === null);
  });

  const onRetire = () => {
    retired = true;
    // Retiring during creation is deferred so teardown is not reentrant and
    // any synchronous withdrawal is still accepted before EOF.
    if (creating) return;
    dispose();
  };

  creating = true;
  try {
    monitor = createTicketQualityMonitor({ session, authority, scope: fields, publisher, onRetire });
  } catch {
    creating = false;
    failClosed();
    return { dispose: () => {}, done };
  }
  creating = false;
  if (failed) stopMonitor();
  if (retired) dispose();

  return { dispose, done };
}
