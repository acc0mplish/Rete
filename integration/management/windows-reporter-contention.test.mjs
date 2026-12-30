import assert from 'node:assert/strict';
import { once } from 'node:events';
import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { DatabaseSync } from 'node:sqlite';
import { test } from 'node:test';
import { isMainThread, parentPort, Worker, workerData } from 'node:worker_threads';
import { openWindowsReporterState } from './windows-reporter.mjs';

if (!isMainThread) {
  const db = new DatabaseSync(workerData.path);
  try {
    const start = new Int32Array(workerData.start);
    assert.equal(db.prepare('PRAGMA journal_mode = DELETE').get().journal_mode, 'delete');
    db.exec('BEGIN EXCLUSIVE');
    parentPort.postMessage('locked');

    assert.notEqual(Atomics.wait(start, 0, 0, 5000), 'timed-out', 'reader did not start');
    // Keep the lock across the synchronous read, then release it within the busy timeout.
    Atomics.wait(start, 0, 1, 250);
    db.exec('ROLLBACK');
  } finally {
    db.close();
  }
} else {
  test('Windows reporter generationAt waits for an exclusive SQLite lock', async t => {
    const directory = mkdtempSync(join(tmpdir(), 'rete-reporter-contention-'));
    t.after(() => rmSync(directory, { recursive: true, force: true }));
    const path = join(directory, 'reporter.sqlite');
    const binding = {
      installation: '00000000-0000-4000-8000-000000000001',
      organizationId: 'org',
      id: 'pc-1',
      generation: 7,
      scope: 'user',
    };
    const reporter = openWindowsReporterState(path);
    try {
      const revision = reporter.setOwner(binding, null, null);
      assert.ok(revision);
      const start = new Int32Array(new SharedArrayBuffer(Int32Array.BYTES_PER_ELEMENT));
      const worker = new Worker(new URL(import.meta.url), {
        workerData: { path, start: start.buffer },
        execArgv: [],
      });
      let workerError;
      worker.on('error', error => { workerError = error; });
      const exited = new Promise(resolve => worker.once('exit', resolve));
      try {
        const ready = await Promise.race([once(worker, 'message'), exited]);
        assert.deepEqual(ready, ['locked']);
        Atomics.store(start, 0, 1);
        Atomics.notify(start, 0);
        assert.equal(reporter.generationAt(binding.installation, revision), binding.generation);
      } finally {
        // Join the worker even when the read throws, so its connection closes before cleanup.
        const code = await exited;
        if (workerError) throw workerError;
        assert.equal(code, 0);
      }
    } finally {
      reporter.close();
    }
  });
}
