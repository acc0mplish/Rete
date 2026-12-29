import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { dirname, isAbsolute } from 'node:path';
import { pathToFileURL } from 'node:url';
import { validateRecord } from './watch-journal.mjs';

const unavailable = 'Watch evidence unavailable';
const uuidV4 = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
const maxSize = 4096;
const phases = ['starting', 'sending', 'accepted'];
const metadata = ['dev', 'ino', 'uid', 'gid', 'mode', 'nlink', 'size', 'mtimeNs', 'ctimeNs'];
const statOptions = { bigint: true };
const noFollowRead = constants.O_RDONLY | constants.O_NOFOLLOW;

function requireEvidence(condition) {
  if (!condition) throw new Error(unavailable);
}

async function openSnapshot(path, flags, validate, snapshots) {
  const before = await lstat(path, statOptions);
  requireEvidence(validate(before));
  const handle = await open(path, flags);
  const snapshot = { path, handle, before };
  snapshots.push(snapshot);
  requireSameMetadata(before, await handle.stat(statOptions));
  return handle;
}

function requireSameMetadata(before, after) {
  requireEvidence(metadata.every(field => before[field] === after[field]));
}

async function readEvidence(handle) {
  const buffer = Buffer.alloc(maxSize + 1);
  let length = 0;
  while (length < buffer.length) {
    const { bytesRead } = await handle.read(buffer, length, buffer.length - length, length);
    if (bytesRead === 0) break;
    length += bytesRead;
  }
  requireEvidence(length > 0 && length <= maxSize);
  return new TextDecoder('utf-8', { fatal: true, ignoreBOM: true })
    .decode(buffer.subarray(0, length));
}

function parseState(contents) {
  const { id, generation, fingerprint, sequence } = JSON.parse(contents);
  requireEvidence(typeof id === 'string' && /^[A-Za-z0-9_-]{1,64}$/.test(id) &&
    Number.isSafeInteger(generation) && generation > 0 &&
    typeof fingerprint === 'string' && /^[0-9a-f]{64}$/.test(fingerprint) &&
    Number.isSafeInteger(sequence) && sequence > 0 &&
    contents === JSON.stringify({ id, generation, fingerprint, sequence }) + '\n');
  return { id, generation, sequence };
}

function inspectJournal(contents, local, operationId) {
  const lines = contents.split('\n');
  requireEvidence(lines.pop() === '' && lines.length >= 1 && lines.length <= phases.length);
  let firstRecord;
  let record;
  let previousTime = -Infinity;
  let timely = true;
  for (const [index, line] of lines.entries()) {
    const { phase, recordedAt, ...fields } = JSON.parse(line);
    record = validateRecord(fields);
    const time = Date.parse(recordedAt);
    requireEvidence(phase === phases[index] && typeof recordedAt === 'string' &&
      recordedAt.length === 24 && Number.isFinite(time) &&
      new Date(time).toISOString() === recordedAt &&
      line === JSON.stringify({ ...record, phase, recordedAt }) &&
      record.id === local.id && record.generation === local.generation &&
      record.operationId === operationId);

    const canonicalRecord = JSON.stringify(record);
    firstRecord ??= canonicalRecord;
    requireEvidence(canonicalRecord === firstRecord);
    const remaining = Date.parse(record.expiresAt) - time;
    timely = timely && time >= previousTime && remaining > 0 && remaining <= 60_000;
    previousTime = time;
  }

  const phase = phases[lines.length - 1];
  const { attempt, sequence } = record;
  const localSequence = local.sequence;
  const state = phase === 'accepted' && timely && localSequence >= sequence ? 'recorded' : 'checking';
  return { phase, attempt, sequence, localSequence, state };
}

export async function inspectWatch(statePath, operationId) {
  const snapshots = [];
  try {
    try {
      requireEvidence(typeof process.getuid === 'function' && process.platform !== 'win32' &&
        typeof statePath === 'string' && isAbsolute(statePath) &&
        typeof operationId === 'string' && operationId.length === 36 && uuidV4.test(operationId));

      const uid = BigInt(process.getuid());
      const parent = dirname(statePath).replace(/\/+$/, '') || '/';
      await openSnapshot(parent, noFollowRead | constants.O_DIRECTORY,
        info => info.isDirectory() && info.uid === uid && (info.mode & 0o022n) === 0n, snapshots);

      const validateFile = info => info.isFile() && info.uid === uid && info.nlink === 1n &&
        (info.mode & 0o7777n) === 0o600n && info.size >= 1n && info.size <= BigInt(maxSize);
      const flags = noFollowRead | constants.O_NONBLOCK;
      const state = await openSnapshot(statePath, flags, validateFile, snapshots);
      const journal = await openSnapshot(statePath + '.watch-' + operationId + '.jsonl',
        flags, validateFile, snapshots);
      const local = parseState(await readEvidence(state));
      const result = inspectJournal(await readEvidence(journal), local, operationId);

      for (const { path, handle, before } of snapshots.slice().reverse()) {
        requireSameMetadata(before, await lstat(path, statOptions));
        requireSameMetadata(before, await handle.stat(statOptions));
      }
      return result;
    } finally {
      await Promise.all(snapshots.map(({ handle }) => handle.close()));
    }
  } catch {
    throw new Error(unavailable);
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  try {
    requireEvidence(process.argv.length === 4);
    const result = await inspectWatch(process.argv[2], process.argv[3]);
    process.stdout.write(JSON.stringify(result) + '\n');
  } catch {
    process.stderr.write(unavailable + '\n');
    process.exitCode = 1;
  }
}
