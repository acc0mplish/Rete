import assert from 'node:assert/strict';
import { chmod, lstat, mkdtemp, readFile, readdir, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { openWatchJournal } from './watch-journal.mjs';

const record = {
  id: 'device_01',
  generation: 2,
  sequence: 17,
  requestId: '0b4c60dc-1e08-4167-96d0-c83e01ff52a1',
  operationId: 'd3a87e59-e6b8-456e-a075-25fb12adf093',
  attempt: 1,
  expiresAt: '2030-01-01T00:00:00.000Z',
};
const posix = { skip: process.platform === 'win32' };
const exists = { code: 'EEXIST' };

async function fixture(t) {
  const dir = await mkdtemp(join(tmpdir(), 'rete-watch-journal-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const state = join(dir, 'state.json');
  return { dir, state, journalPath: state + '.watch-' + record.operationId + '.jsonl' };
}

test('persists owner-only rows in order and retains the file on close', posix, async t => {
  const { state, journalPath } = await fixture(t);
  const readRows = async () => (await readFile(journalPath, 'utf8')).trimEnd().split('\n').map(JSON.parse);
  const journal = await openWatchJournal(state, record);
  t.after(() => journal.close());
  const info = await lstat(journalPath);
  assert.ok(info.isFile());
  assert.equal(info.uid, process.getuid());
  assert.equal(info.mode & 0o7777, 0o600);
  assert.deepEqual((await readRows()).map(row => row.phase), ['starting']);
  await assert.rejects(journal.append('accepted'), /transition/);
  const sending = journal.append('sending');
  await assert.rejects(journal.append('sending'), /transition/);
  await sending;
  await journal.append('accepted');
  await assert.rejects(journal.append('accepted'), /transition/);
  await journal.close();
  await assert.rejects(journal.append('sending'), /transition/);
  const rows = await readRows();
  assert.deepEqual(rows.map(row => row.phase), ['starting', 'sending', 'accepted']);
  for (const { phase, recordedAt, ...savedRecord } of rows) {
    assert.deepEqual(savedRecord, record);
    assert.equal(new Date(recordedAt).toISOString(), recordedAt);
  }
});

test('one concurrent opener wins and a restart or different binding cannot reuse its file', posix, async t => {
  const { state } = await fixture(t);
  const results = await Promise.allSettled(Array.from({ length: 4 }, () => openWatchJournal(state, record)));
  const winners = results.filter(result => result.status === 'fulfilled');
  for (const { value } of winners) await value.close();
  assert.equal(winners.length, 1);
  for (const result of results.filter(result => result.status === 'rejected')) {
    assert.equal(result.reason.code, 'EEXIST');
  }
  await assert.rejects(openWatchJournal(state, { ...record, attempt: 2 }), exists);
  await assert.rejects(openWatchJournal(state, { ...record, id: 'other', generation: 3 }), exists);
});

test('blocks preexisting empty, partial, and symlink entries without modifying them', posix, async t => {
  for (const contents of ['', '{"phase":"start']) {
    const { state, journalPath } = await fixture(t);
    await writeFile(journalPath, contents, { flag: 'wx', mode: 0o600 });
    await assert.rejects(openWatchJournal(state, record), exists);
    assert.equal(await readFile(journalPath, 'utf8'), contents);
  }

  const { state, journalPath } = await fixture(t);
  await symlink(state, journalPath);
  await assert.rejects(openWatchJournal(state, record), exists);
  assert.ok((await lstat(journalPath)).isSymbolicLink());
  await assert.rejects(lstat(state), { code: 'ENOENT' });
});

test('rejects malformed records and unsafe directories before creating a journal', posix, async t => {
  const { dir, state } = await fixture(t);
  for (const changes of [
    { id: 'invalid/id' }, { generation: 0 }, { sequence: 2 ** 53 }, { attempt: 4 },
    { operationId: '../bad' }, { requestId: record.requestId.toUpperCase() },
    { operationId: record.operationId.replace('-456e-', '-156e-') },
    { expiresAt: '2030-02-30T00:00:00.000Z' }, { expiresAt: '2030-01-01T00:00:00Z' },
    { body: 'unexpected field' },
  ]) {
    await assert.rejects(openWatchJournal(state, { ...record, ...changes }), /Invalid watch journal record/);
  }
  await chmod(dir, 0o770);
  await assert.rejects(openWatchJournal(state, record), /Unsafe watch journal directory/);
  assert.deepEqual(await readdir(dir), []);
});
