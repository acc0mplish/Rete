import { validateReportLease } from './registry/report-lease-input.mjs';
import { validateRecord } from './watch-journal.mjs';
import { runWatchOnce } from './watch-once.mjs';

import { DatabaseSync } from 'node:sqlite';
import { openWindowsReporterState as openOwnerStore } from './windows-reporter-state.mjs';

// Cold starts need the binding stored alongside the revision. Read both from
// the original store and let setOwner reject any intervening revision change.
export function openWindowsReporterState(path) {
  const ownership = openOwnerStore(path);
  let reader;
  try {
    reader = new DatabaseSync(path, { readOnly: true, timeout: 1000 });
    const read = reader.prepare(
      'SELECT binding FROM windows_reporter_owner WHERE installation = ? AND revision = ?',
    );
    return {
      ...ownership,
      generationAt(installation, revision) {
        const row = read.get(installation, revision);
        if (!row) return undefined;
        const key = JSON.parse(row.binding);
        return Array.isArray(key) ? key[2] : undefined;
      },
      close() {
        try { reader.close(); } finally { ownership.close(); }
      },
    };
  } catch (error) {
    reader?.close();
    ownership.close();
    throw error;
  }
}

// Callbacks follow runWatchOnce. send must resolve only for an accepted report.
export async function runWindowsReporter({
  ownership, binding, revision, candidate, url, tls, body, signal, lease, send, sendWithAdmission, persistSequence,
}) {
  signal.throwIfAborted();
  const run = ownership.begin(binding, revision, candidate);
  if (!run) return { state: 'standby' };
  const stale = new Error('Windows reporter owner changed');
  const duplicate = new Error('Windows reporter result already recorded');
  const check = deadline => {
    deadline.throwIfAborted();
    if (!run.current()) throw stale;
  };

  let operationId;
  try {
    if (typeof lease !== 'function' || typeof (sendWithAdmission ?? send) !== 'function' ||
        typeof persistSequence !== 'function' || body?.id !== binding.id ||
        body.generation !== binding.generation || body.os !== 'windows' ||
        !Number.isSafeInteger(body.sequence) || body.sequence < 1) {
      throw new Error('Invalid Windows reporter callbacks or report binding');
    }
    const report = Object.freeze({ ...body });
    const outcome = await runWatchOnce({
      url, tls, body: report, signal,
      async lease(target, credentials, request, deadline) {
        check(deadline);
        validateReportLease(request);
        const reply = await lease(target, credentials, request, deadline);
        check(deadline);
        return reply;
      },
      async journal(_path, entry) {
        check(signal);
        operationId = validateRecord(entry).operationId;
        if (run.hasResult(operationId)) throw duplicate;
        return {
          append() { check(signal); },
          close() {},
        };
      },
      async persistSequence() {
        check(signal);
        await persistSequence();
        check(signal);
      },
      async send(target, credentials, payload, deadline) {
        check(deadline);
        // Trusted local transports call admit immediately before a synchronous write
        // after any waits. This cannot recall an already committed or remote send.
        if (sendWithAdmission) {
          await sendWithAdmission(target, credentials, payload, deadline, () => check(deadline));
        } else {
          await send(target, credentials, payload, deadline);
        }
        check(deadline);
      },
    });
    check(signal);
    if (outcome.state === 'accepted' && !run.complete(operationId, report.sequence)) {
      return { state: run.current() ? 'duplicate' : 'superseded' };
    }
    return outcome;
  } catch (error) {
    if (error === stale) return { state: 'superseded' };
    if (error === duplicate) return { state: 'duplicate' };
    throw error;
  } finally {
    run.release();
  }
}
