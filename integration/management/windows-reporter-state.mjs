import { randomUUID } from 'node:crypto';
import { isAbsolute } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { isOperationId } from './registry/receipts.mjs';
import { prepareWindowsReservations } from './windows-reporter-reservations.mjs';
import { isDeviceId } from './registry/validation.mjs';

const positive = value => Number.isSafeInteger(value) && value > 0;

function bindingKey({ organizationId, id, generation, scope }) {
  if (!isDeviceId(organizationId) || !isDeviceId(id) || !positive(generation) ||
      !['system', 'user'].includes(scope)) {
    throw new Error('Invalid Windows reporter binding');
  }
  return JSON.stringify([organizationId, id, generation, scope]);
}

export function openWindowsReporterState(path) {
  if (typeof path !== 'string' || !isAbsolute(path)) {
    throw new Error('Windows reporter database requires an absolute local path');
  }
  const db = new DatabaseSync(path, { timeout: 1000 });
  try {
    db.exec(`
      PRAGMA synchronous = FULL;
      CREATE TABLE IF NOT EXISTS windows_reporter_owner (
        installation TEXT PRIMARY KEY,
        binding TEXT NOT NULL,
        revision TEXT NOT NULL,
        owner TEXT,
        active_run TEXT
      ) STRICT;
      CREATE TABLE IF NOT EXISTS windows_reporter_result (
        installation TEXT NOT NULL,
        binding TEXT NOT NULL,
        operation TEXT NOT NULL,
        sequence INTEGER NOT NULL,
        PRIMARY KEY (installation, binding, operation)
      ) STRICT;
    `);

    const reservation = prepareWindowsReservations(db);
    const read = db.prepare('SELECT revision FROM windows_reporter_owner WHERE installation = ?');
    const replace = db.prepare(`
      INSERT INTO windows_reporter_owner (installation, binding, revision, owner)
      SELECT ?, ?, ?, ?
      WHERE ? IS NULL OR EXISTS (
        SELECT 1 FROM windows_reporter_owner WHERE installation = ? AND revision = ?
      )
      ON CONFLICT (installation) DO UPDATE SET
        binding = excluded.binding, revision = excluded.revision,
        owner = excluded.owner, active_run = NULL
      WHERE windows_reporter_owner.revision = ?
    `);
    const start = db.prepare(`
      UPDATE windows_reporter_owner SET active_run = ?
      WHERE installation = ? AND binding = ? AND revision = ? AND owner = ?
        AND active_run IS NULL
    `);
    const current = db.prepare(`
      SELECT 1 FROM windows_reporter_owner
      WHERE installation = ? AND binding = ? AND revision = ? AND active_run = ?
    `);
    const finish = db.prepare(`
      UPDATE windows_reporter_owner SET active_run = NULL
      WHERE installation = ? AND binding = ? AND revision = ? AND active_run = ?
    `);
    const complete = db.prepare(`
      INSERT INTO windows_reporter_result (installation, binding, operation, sequence)
      SELECT installation, binding, ?, ? FROM windows_reporter_owner
      WHERE installation = ? AND binding = ? AND revision = ? AND active_run = ?
        AND NOT EXISTS (
          SELECT 1 FROM windows_reporter_result AS result
          WHERE result.installation = windows_reporter_owner.installation
            AND result.binding IN (windows_reporter_owner.binding, ?) AND result.operation = ?
        )
    `);

    return {
      close: () => db.close(),
      revision(installation) {
        if (!isOperationId(installation)) throw new Error('Invalid Windows installation ID');
        return read.get(installation)?.revision ?? null;
      },
      setOwner(binding, expectedRevision, candidate) {
        const key = bindingKey(binding);
        const { installation, scope } = binding;
        if (!isOperationId(installation) ||
            (expectedRevision !== null && !isOperationId(expectedRevision))) {
          throw new Error('Invalid Windows reporter owner revision');
        }
        const role = scope === 'system' ? 'service' : 'tray';
        if (candidate !== null) {
          if (!['service', 'tray'].includes(candidate?.role) || !isOperationId(candidate.instance)) {
            throw new Error('Invalid Windows reporter candidate');
          }
          if (candidate.role !== role) return null;
        }
        const revision = randomUUID();
        const updated = replace.run(installation, key, revision, candidate?.instance ?? null,
          expectedRevision, installation, expectedRevision, expectedRevision);
        return updated.changes === 1 ? revision : null;
      },
      begin(binding, revision, candidate) {
        const key = bindingKey(binding);
        const { installation, scope } = binding;
        if (!isOperationId(installation) || !isOperationId(revision) ||
            !isOperationId(candidate?.instance) ||
            candidate.role !== (scope === 'system' ? 'service' : 'tray')) return null;

        const run = randomUUID();
        if (start.run(run, installation, key, revision, candidate.instance).changes !== 1) return null;
        const fenced = [installation, key, revision, run];
        const isCurrent = () => Boolean(current.get(...fenced));
        const runReservation = reservation(installation, key, isCurrent);
        const otherScopeKey = JSON.stringify([...JSON.parse(key).slice(0, 3),
          scope === 'system' ? 'user' : 'system']);
        return {
          current: isCurrent,
          reservation: runReservation,
          hasResult: runReservation.hasResult,
          complete(operation, sequence) {
            if (!isOperationId(operation) || !positive(sequence)) {
              throw new Error('Invalid Windows reporter completion');
            }
            return complete.run(operation, sequence, ...fenced, otherScopeKey, operation).changes === 1;
          },
          release: () => finish.run(...fenced),
        };
      },
    };
  } catch (error) {
    db.close();
    throw error;
  }
}
