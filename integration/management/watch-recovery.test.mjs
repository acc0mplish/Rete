import assert from 'node:assert/strict';
import { lstat, mkdtemp, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import test from 'node:test';
import { openWatchJournal } from './watch-journal.mjs';
import { inspectWatch } from './watch-recovery.mjs';

const epoch = Date.parse('2026-05-01T12:00:00.000Z');
const iso = offset => new Date(epoch + offset).toISOString();
const device = { id: 'fixture-device', generation: 4, fingerprint: 'a'.repeat(64) };
const record = {
  id: device.id,
  generation: device.generation,
  sequence: 7,
  requestId: '11111111-1111-4111-8111-111111111111',
  operationId: '22222222-2222-4222-8222-222222222222',
  attempt: 2,
  expiresAt: iso(60_000),
};
const otherId = '33333333-3333-4333-8333-333333333333';
const phases = ['starting', 'sending', 'accepted'];
const unavailable = { name: 'Error', message: 'Watch evidence unavailable' };
const posix = { skip: process.platform === 'win32' };
const line = value => JSON.stringify(value) + '\n';

async function fixture(t, localSequence, times) {
  const directory = await mkdtemp(join(await realpath(tmpdir()), 'rete-watch-recovery-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const statePath = join(directory, 'state.json');
  const journalPath = statePath + '.watch-' + record.operationId + '.jsonl';
  await writeFile(statePath, line({ ...device, sequence: localSequence }), { mode: 0o600 });

  t.mock.timers.enable({ apis: ['Date'], now: epoch + times[0] });
  try {
    const journal = await openWatchJournal(statePath, record);
    try {
      for (let index = 1; index < times.length; index++) {
        t.mock.timers.setTime(epoch + times[index]);
        await journal.append(phases[index]);
      }
    } finally {
      await journal.close();
    }
  } finally {
    t.mock.timers.reset();
  }
  return { directory, statePath, journalPath };
}

async function snapshot({ directory, statePath, journalPath }) {
  const files = await Promise.all([statePath, journalPath].map(async path => {
    const bytes = await readFile(path);
    const { dev, ino, mode, uid, nlink, mtimeNs, ctimeNs } = await lstat(path, { bigint: true });
    return { bytes, dev, ino, mode, uid, nlink, mtimeNs, ctimeNs };
  }));
  return { entries: (await readdir(directory)).sort(), files };
}

async function assertResult(files, phase, localSequence, state) {
  const before = await snapshot(files);
  const result = await inspectWatch(files.statePath, record.operationId);
  assert.deepEqual(result, { phase, attempt: 2, sequence: 7, localSequence, state });
  const serialized = JSON.stringify(result);
  for (const privateValue of [
    files.statePath, files.journalPath, device.id, device.fingerprint,
    record.requestId, record.operationId, record.expiresAt, iso(0),
  ]) {
    assert.equal(serialized.includes(privateValue), false);
  }
  assert.deepEqual(await snapshot(files), before);
}

for (const [phase, localSequence, state] of [
  ['starting', 6, 'checking'],
  ['starting', 8, 'checking'],
  ['sending', 6, 'checking'],
  ['sending', 7, 'checking'],
  ['sending', 8, 'checking'],
  ['accepted', 6, 'checking'],
  ['accepted', 7, 'recorded'],
  ['accepted', 8, 'recorded'],
]) {
  test(`recovery reports ${phase} with local sequence ${localSequence} as ${state}`, posix, async t => {
    const times = [0, 1_000, 2_000].slice(0, phases.indexOf(phase) + 1);
    await assertResult(await fixture(t, localSequence, times), phase, localSequence, state);
  });
}

for (const [label, times, state] of [
  ['one millisecond inside the window at both ends', [1, 30_000, 59_999], 'recorded'],
  ['exact expiry', [0, 1_000, 60_000], 'checking'],
  ['past expiry', [0, 1_000, 60_001], 'checking'],
  ['one millisecond earlier than the window', [-1, 1_000, 2_000], 'checking'],
  ['clock reversal before sending', [1_000, 999, 2_000], 'checking'],
  ['clock reversal before acceptance', [0, 2_000, 1_999], 'checking'],
]) {
  test(`recovery reports ${state} for ${label}`, posix, async t => {
    await assertResult(await fixture(t, 7, times), 'accepted', 7, state);
  });
}

function editJournal(source, update) {
  const rows = source.trimEnd().split('\n').map(row => JSON.parse(row));
  update(rows);
  return rows.map(line).join('');
}

for (const [label, target, tamper] of [
  ['duplicate state key', 'statePath', source => source.replace('{', '{"sequence":7,')],
  ['extra state whitespace', 'statePath', source => source.replace('{', '{ ')],
  ['reordered state keys', 'statePath', () => line({ sequence: 7, ...device })],
  ['extra state field', 'statePath', () => line({ ...device, sequence: 7, extra: true })],
  ['uppercase fingerprint', 'statePath', () => line({ ...device, fingerprint: 'A'.repeat(64), sequence: 7 })],
  ['missing state line ending', 'statePath', source => source.slice(0, -1)],
  ['invalid UTF-8 state', 'statePath', source => Buffer.concat([Buffer.from(source.slice(0, -1)), Buffer.from([0xff, 0x0a])])],
  ['device ID mismatch', 'statePath', () => line({ ...device, id: 'other-device', sequence: 7 })],
  ['generation mismatch', 'statePath', () => line({ ...device, generation: 5, sequence: 7 })],
  ['duplicate journal key', 'journalPath', source => source.replace('{', '{"attempt":2,')],
  ['extra journal whitespace', 'journalPath', source => source.replace('{', '{ ')],
  ['reordered journal keys', 'journalPath', source => editJournal(source, rows => {
    const { recordedAt, ...fields } = rows[1];
    rows[1] = { recordedAt, ...fields };
  })],
  ['truncated journal line', 'journalPath', source => source.slice(0, -2)],
  ['missing journal line ending', 'journalPath', source => source.slice(0, -1)],
  ['phase out of order', 'journalPath', source => editJournal(source, rows => rows.reverse())],
  ['request ID mismatch', 'journalPath', source => editJournal(source, rows => { rows[1].requestId = otherId; })],
  ['journal sequence mismatch', 'journalPath', source => editJournal(source, rows => { rows[1].sequence++; })],
  ['operation ID disagrees with filename', 'journalPath', source => editJournal(source, rows => {
    for (const row of rows) row.operationId = otherId;
  })],
  ['noncanonical timestamp', 'journalPath', source => editJournal(source, rows => {
    rows[1].recordedAt = rows[1].recordedAt.replace('.000Z', 'Z');
  })],
]) {
  test(`recovery rejects ${label} with a fixed error and no changes`, posix, async t => {
    const files = await fixture(t, 7, [0, 1_000, 2_000]);
    await writeFile(files[target], tamper(await readFile(files[target], 'utf8')));
    const before = await snapshot(files);
    await assert.rejects(inspectWatch(files.statePath, record.operationId), unavailable);
    assert.deepEqual(await snapshot(files), before);
  });
}

test('recovery rejects a request for another operation without creating evidence', posix, async t => {
  const files = await fixture(t, 7, [0, 1_000, 2_000]);
  const before = await snapshot(files);
  await assert.rejects(inspectWatch(files.statePath, otherId), unavailable);
  assert.deepEqual(await snapshot(files), before);
});
