import { createHash } from 'node:crypto';
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync,
  readdirSync, realpathSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { hasDuplicateJsonKeys } from '../../registry/validation.mjs';

const MAX_JSON = 65536;
const MAX_FRAME = 30000;
const SCREEN_OVERHEAD = 4 + 24 + 24; // Frame length, video header, seal overhead.
const INPUT_BYTES = 4 + 18 + 24; // Frame length, fixed CBOR mouse move, seal overhead.

function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

const statOptions = { bigint: true };

function requireStable(entry, current) {
  if (entry.dev !== current.dev || entry.ino !== current.ino ||
      entry.ctimeNs !== current.ctimeNs || entry.mtimeNs !== current.mtimeNs ||
      entry.mode !== current.mode || entry.uid !== current.uid) throw new Error();
}

function withPrivateDirectory(folder, read) {
  const entry = lstatSync(folder, statOptions);
  if (!isAbsolute(folder) || !entry.isDirectory() || entry.uid !== BigInt(process.geteuid()) ||
      (entry.mode & 0o7777n) !== 0o700n || realpathSync.native(folder) !== folder) throw new Error();
  const fd = openSync(folder, constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW);
  try {
    requireStable(entry, fstatSync(fd, statOptions));
    const result = read();
    if (realpathSync.native(folder) !== folder) throw new Error();
    requireStable(entry, lstatSync(folder, statOptions));
    requireStable(entry, fstatSync(fd, statOptions));
    return result;
  } finally {
    closeSync(fd);
  }
}

function boundedFile(path, max) {
  const entry = lstatSync(path, statOptions);
  if (!entry.isFile() || entry.uid !== BigInt(process.geteuid()) ||
      (entry.mode & 0o7777n) !== 0o600n || entry.nlink !== 1n ||
      entry.size < 1n || entry.size > BigInt(max)) throw new Error();
  function checkFile(current) {
    requireStable(entry, current);
    if (current.nlink !== 1n || current.size !== entry.size) throw new Error();
  }
  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    checkFile(fstatSync(fd, statOptions));
    const bytes = Buffer.alloc(Number(entry.size) + 1);
    let offset = 0;
    while (offset < bytes.length) {
      const count = readSync(fd, bytes, offset, bytes.length - offset, null);
      if (count === 0) break;
      offset += count;
    }
    checkFile(fstatSync(fd, statOptions));
    checkFile(lstatSync(path, statOptions));
    if (offset !== bytes.length - 1) throw new Error();
    return bytes.subarray(0, offset);
  } finally {
    closeSync(fd);
  }
}

function strictJson(bytes) {
  const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const value = JSON.parse(source);
  if (hasDuplicateJsonKeys(source)) throw new Error();
  return value;
}

export function readReport(path, carrier) {
  try {
    if (!isAbsolute(path) || realpathSync.native(path) !== path) throw new Error();
    return withPrivateDirectory(dirname(path), () => strictJson(boundedFile(path, MAX_JSON)));
  } catch {
    throw new Error(`${carrier} report: invalid JSON or unreadable file`);
  }
}

function exact(value, keys) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === keys.length && keys.every((key) => Object.hasOwn(value, key));
}

function checkEntries(folder, names) {
  const entries = readdirSync(folder);
  if (entries.length !== names.size || !entries.every((name) => names.has(name))) throw new Error();
}

export function verifyEvidence(quic, tls) {
  try {
    const folder = process.env.RETE_SESSION_CORPUS;
    const digest = process.env.RETE_SESSION_CORPUS_SHA256;
    if (!folder || !isAbsolute(folder) || !/^[0-9a-f]{64}$/.test(digest ?? '') ||
        digest !== quic.corpusSha256 || digest !== tls.corpusSha256) throw new Error();
    withPrivateDirectory(folder, () => verifyCorpus(folder, digest, quic));
  } catch {
    throw new Error('corpus: invalid evidence');
  }
}

function verifyCorpus(folder, digest, quic) {
  const samples = quic.generations.flatMap(({ generation, rounds }) => rounds.map((round) => ({
    generation, round, name: `g${generation}-${round.side}.h264`,
  })));
  const names = new Set(['index.json', ...samples.map(({ name }) => name)]);
  checkEntries(folder, names);
  const bytes = boundedFile(join(folder, 'index.json'), MAX_JSON);
  if (sha256(bytes) !== digest) throw new Error();
  const index = strictJson(bytes);
  if (!exact(index, ['schemaVersion', 'frames']) || index.schemaVersion !== 1 ||
      !Array.isArray(index.frames) || index.frames.length !== samples.length) throw new Error();

  for (const [position, { generation, round, name }] of samples.entries()) {
    const frame = index.frames[position];
    if (!exact(frame, ['generation', 'side', 'sha256', 'bytes']) ||
        frame.generation !== generation || frame.side !== round.side ||
        !Number.isSafeInteger(frame.bytes) || frame.bytes < 1 || frame.bytes > MAX_FRAME ||
        round.screenBytes !== frame.bytes + SCREEN_OVERHEAD || round.inputBytes !== INPUT_BYTES) {
      throw new Error();
    }
    const payload = boundedFile(join(folder, name), MAX_FRAME);
    if (payload.length !== frame.bytes || sha256(payload) !== frame.sha256) throw new Error();
  }
  checkEntries(folder, names);
}
