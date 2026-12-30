import { certificateFingerprint, positive } from './report-sequence.mjs';
import { sendReport } from './report-ack.mjs';
import { sendWatchLease } from './watch-transport.mjs';
import { validPreflight } from './registry/preflight.mjs';
import { prepareWindowsReadiness, snapshotReadinessRecord } from './windows-readiness.mjs';

export function prepareWindowsReservations(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS windows_reporter_sequence (
      installation TEXT NOT NULL,
      registration TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      sequence INTEGER NOT NULL,
      PRIMARY KEY (installation, registration)
    ) STRICT
  `);
  const read = db.prepare(`
    SELECT fingerprint, sequence FROM windows_reporter_sequence
    WHERE installation = ? AND registration = ?
  `);
  const history = db.prepare(`
    SELECT max(sequence) AS sequence FROM windows_reporter_result
    WHERE installation = ? AND binding IN (?, ?)
  `);
  const result = db.prepare(`
    SELECT 1 FROM windows_reporter_result
    WHERE installation = ? AND binding IN (?, ?) AND operation = ?
  `);
  const save = db.prepare(`
    INSERT INTO windows_reporter_sequence VALUES (?, ?, ?, ?)
    ON CONFLICT (installation, registration) DO UPDATE SET sequence = excluded.sequence
  `);
  function transaction(action) {
    db.exec('BEGIN IMMEDIATE');
    try {
      const value = action();
      db.exec('COMMIT');
      return value;
    } catch (error) {
      if (db.isTransaction) db.exec('ROLLBACK');
      throw error;
    }
  }
  return (installation, binding, current) => {
    const registration = JSON.parse(binding).slice(0, 3);
    const key = [installation, JSON.stringify(registration)];
    const scopes = ['system', 'user'].map(scope => JSON.stringify([...registration, scope]));
    const historyKey = [installation, ...scopes];
    const floor = () => Math.max(
      read.get(...key)?.sequence ?? 0, history.get(...historyKey).sequence ?? 0,
    );
    return {
      sequence: floor,
      hasResult: operation => Boolean(result.get(...historyKey, operation)),
      reserve(fingerprint, sequence, admit) {
        return transaction(() => {
          if (!current()) return false;
          admit?.();
          const previous = read.get(...key);
          if ((previous && previous.fingerprint !== fingerprint) ||
              !positive(sequence) || !positive(sequence + 1) || sequence <= floor()) {
            throw new Error('Invalid Windows reporter sequence or certificate binding');
          }
          if (save.run(...key, fingerprint, sequence).changes !== 1) {
            throw new Error('Windows reporter sequence write rejected');
          }
          const saved = read.get(...key);
          if (saved?.sequence !== sequence || saved.fingerprint !== fingerprint) {
            throw new Error('Windows reporter sequence write rejected');
          }
          return true;
        });
      },
      dispatch(fingerprint, sequence, write) {
        return transaction(() => {
          if (!current()) return false;
          const saved = read.get(...key);
          if (saved?.sequence !== sequence || saved.fingerprint !== fingerprint) {
            throw new Error('Windows reporter sequence reservation unavailable');
          }
          // Start the synchronous HTTPS request write while the owner fence holds.
          write();
          return true;
        });
      },
    };
  };
}

function copyCredentials(tls) {
  const copy = value => Array.isArray(value) ? value.map(copy) :
    Buffer.isBuffer(value) ? Buffer.from(value) : value;
  return Object.fromEntries(Object.entries(tls).map(([key, value]) => [key, copy(value)]));
}

// The lifecycle controller supplies the approved binding and its selected owner.
export async function runDurableWindowsReporter({
  ownership, binding, revision, candidate, url, tls, body, signal, lease = sendWatchLease, readiness,
}) {
  const runner = readiness === undefined ? await import('./windows-reporter.mjs') : null;
  signal.throwIfAborted();
  if (readiness !== undefined) {
    binding = snapshotReadinessRecord(binding);
    candidate = snapshotReadinessRecord(candidate);
  }
  const original = ownership.begin(binding, revision, candidate);
  if (!original) return { state: 'standby' };
  const superseded = new Error('Windows reporter owner changed');
  try {
    let checkReadiness;
    let admitReservation;
    if (readiness !== undefined) {
      if (!original.current()) throw superseded;
      const { body: report, preflight, check } = prepareWindowsReadiness(readiness, binding, body);
      checkReadiness = check;
      body = report;
      tls = Object.freeze(copyCredentials(tls));
      const endpoint = String(url);
      url = endpoint;
      const requestLease = lease;
      lease = (_target, _credentials, request, deadline) => {
        check();
        return requestLease(new URL(endpoint), copyCredentials(tls), request, deadline);
      };
      admitReservation = () => {
        check();
        if (!validPreflight(body.os, preflight)) throw new Error('Invalid Windows readiness');
      };
    }
    const { runWindowsReporter } = runner ?? await import('./windows-reporter.mjs');
    if (checkReadiness && !original.current()) throw superseded;
    const reservation = original.reservation;
    const floor = reservation.sequence();
    const sequence = body.sequence ?? floor + 1;
    if (sequence <= floor) throw new Error('Invalid Windows reporter sequence or certificate binding');
    if (!positive(sequence) || !positive(sequence + 1)) throw new Error('Reporter sequence exhausted');
    const fingerprint = certificateFingerprint(tls.cert);
    // Reuse the acquired run throughout claim, reservation, dispatch and completion.
    return await runWindowsReporter({
      ownership: { begin: () => ({
        ...original, hasResult: reservation.hasResult, release() {},
      }) },
      binding, revision, candidate, url, tls, body: { ...body, sequence }, signal, lease,
      persistSequence() {
        if (!reservation.reserve(fingerprint, sequence, admitReservation)) throw superseded;
      },
      async sendWithAdmission(target, credentials, payload, deadline, admit) {
        let ack;
        try {
          if (!reservation.dispatch(fingerprint, sequence, () => {
            admit();
            checkReadiness?.();
            ack = sendReport(target, credentials, payload, deadline);
          })) throw superseded;
        } catch (error) {
          // SQLite can fail after the synchronous transport write was queued.
          ack?.catch(() => {});
          throw error;
        }
        await ack;
      },
    });
  } catch (error) {
    if (error === superseded) return { state: 'superseded' };
    throw error;
  } finally {
    original.release();
  }
}
