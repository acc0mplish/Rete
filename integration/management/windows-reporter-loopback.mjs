import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { createRegistry } from './registry.mjs';
import { openWindowsReporterState } from './windows-reporter.mjs';
import { reporterBody, startReporter } from './windows-reporter-process.mjs';

const organization = { id: 'synthetic-org', label: 'Synthetic organization' };
const admin = { id: 'admin', role: 'admin', label: 'Admin', issuer: 'issuer', subject: 'admin', sites: [] };
const initial = { id: 'pc1', generation: 1, fingerprint: 'a'.repeat(64), site: 's1', name: 'Synthetic PC' };

export const candidate = role => ({ role, instance: randomUUID() });

export function reporterFixture(t, scope = 'user') {
  const directory = mkdtempSync(join(tmpdir(), 'rete-reporter-registry-'));
  const ownerPath = join(directory, 'reporter.sqlite');
  const registryPath = join(directory, 'registry.sqlite');
  const workers = [];
  let ownership;
  let registry;
  let device = initial;
  const binding = { installation: randomUUID(), organizationId: organization.id, id: device.id, scope };
  const reserved = new Map();

  t.after(async () => {
    await Promise.all(workers.map(worker => worker.dispose()));
    ownership?.close();
    registry?.close();
    rmSync(directory, { recursive: true, force: true });
  });

  function reopen(next = device) {
    registry?.close();
    registry = null;
    registry = createRegistry({
      db: registryPath, devices: [next], organization, sites: [{ id: 's1', label: 'Site' }],
      members: [admin],
    });
    device = next;
  }

  function rows(path, query, ...args) {
    const db = new DatabaseSync(path, { readOnly: true });
    try {
      return db.prepare(query).all(...args).map(row => ({ ...row }));
    } finally {
      db.close();
    }
  }

  const watch = () => registry.reportWatch(admin, device.id);
  ownership = openWindowsReporterState(ownerPath);
  reopen();

  return {
    get binding() { return { ...binding, generation: device.generation }; },
    get fingerprint() { return device.fingerprint; },
    reopen,
    setOwner(binding, previous, next) {
      const revision = ownership.setOwner(binding, previous, next);
      assert.ok(revision);
      return revision;
    },
    watch,
    startWatch() {
      return registry.reportWatch(admin, device.id, {
        action: 'start', revision: watch().revision, operationId: randomUUID(),
      }).watch.operationId;
    },
    history: () => registry.detail(admin, device.id).device.recentReports.map(report => report.sequence),
    report: (fingerprint, body) => registry.report(fingerprint, body),
    lease: (fingerprint, body) => registry.reportLease(fingerprint, body),
    results: () => rows(ownerPath, 'SELECT installation, binding, operation, sequence FROM windows_reporter_result ORDER BY rowid'),
    assertLocalDedup(binding, revision, candidate, operation) {
      const reopened = openWindowsReporterState(ownerPath);
      try {
        const run = reopened.begin(binding, revision, candidate);
        assert.ok(run);
        try {
          assert.equal(run.hasResult(operation), true);
          assert.equal(run.complete(operation, 3), false);
        } finally {
          run.release();
        }
      } finally {
        reopened.close();
      }
    },
    attempts: operation => rows(registryPath, `
      SELECT operation_id, id, generation, sequence, attempt, state
      FROM report_lease WHERE operation_id = ? ORDER BY attempt
    `, operation),
    worker() {
      const worker = startReporter(ownerPath);
      workers.push(worker);
      return worker;
    },
    async drive(worker, task, fingerprint = device.fingerprint) {
      const { binding, sequence } = task;
      const body = reporterBody(binding, sequence);
      const phases = [];
      await worker.start(task);
      for (;;) {
        const message = await worker.next();
        switch (message.type) {
          case 'lease': {
            const request = message.body;
            assert.deepEqual([request.id, request.generation, request.sequence],
              [body.id, body.generation, sequence]);
            phases.push(request.action);
            await worker.reply('lease', registry.reportLease(fingerprint, request));
            break;
          }
          case 'reserve':
            assert.equal(message.body, sequence);
            assert.ok(sequence > (reserved.get(body.generation) ?? 0));
            reserved.set(body.generation, sequence);
            phases.push('reserve');
            await worker.reply('reserve');
            break;
          case 'report':
            assert.deepEqual(message.body, body);
            assert.deepEqual(phases, ['claim', 'reserve', 'start']);
            return { body, phases };
          case 'result':
            return { result: message.result, phases };
          default:
            assert.fail(`Unexpected IPC message: ${message.type}`);
        }
      }
    },
  };
}

export async function finishReporter(worker, state) {
  await worker.reply('report');
  assert.deepEqual(await worker.next(), { type: 'result', result: { state } });
  assert.deepEqual(await worker.closed, { code: 0, signal: null });
}

export function assertReceipt(f, binding, operation, sequence) {
  const { id, generation } = binding;
  const watch = f.watch();
  assert.deepEqual([watch.id, watch.generation, watch.watch.operationId, watch.watch.state, watch.watch.sequence],
    [id, generation, operation, 'received', sequence]);
  assert.deepEqual(f.attempts(operation), [
    { operation_id: operation, id, generation, sequence, attempt: 1, state: 'received' },
  ]);
}

export function localResult({ installation, organizationId, id, generation, scope }, operation, sequence) {
  return { installation, binding: JSON.stringify([organizationId, id, generation, scope]), operation, sequence };
}
