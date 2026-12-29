import { constants } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { readManifest } from './build-manifest.mjs';
import { validRelayPool } from './registry/relay-observation-input.mjs';
import { isDeviceId } from './registry/validation.mjs';

const fileName = 'relay-status.json';
const fileError = 'Invalid relay snapshot';
const sampleFields = ['schemaVersion', 'id', 'generation', 'fingerprint', 'pool', 'status', 'sampledAt'];

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

export function relaySource(config) {
  if (!('relaySnapshot' in config)) return;
  if (!Object.hasOwn(config, 'relaySnapshot')) throw new Error('Invalid reporter configuration');
  const source = config.relaySnapshot;
  if (typeof process.getuid !== 'function' || !constants.O_NOFOLLOW || !constants.O_NONBLOCK ||
      !hasFields(source, ['path', 'pool'])) {
    throw new Error('Invalid reporter configuration');
  }
  const { path, pool } = source;
  if (typeof path !== 'string' || path.includes('\0') || !isAbsolute(path) ||
      resolve(path) !== path || basename(path) !== fileName || !validRelayPool(pool)) {
    throw new Error('Invalid reporter configuration');
  }
  return Object.freeze({ path, pool });
}

async function directorySnapshot(path, uid) {
  const parent = dirname(path);
  const paths = [parent];
  while (dirname(paths[0]) !== paths[0]) paths.unshift(dirname(paths[0]));

  const entries = [];
  for (const directory of paths) {
    const info = await lstat(directory, { bigint: true });
    const mode = info.mode & 0o7777n;
    const rootSticky = info.uid === 0n && (mode & 0o1000n) !== 0n;
    if (!info.isDirectory() || (info.uid !== 0n && info.uid !== uid) ||
        ((mode & 0o22n) !== 0n && !rootSticky) ||
        (directory === parent && (info.uid !== uid || mode !== 0o700n))) {
      throw new Error(fileError);
    }
    entries.push(info);
  }
  return entries;
}

export function currentRelayObservation(sample) {
  const { pool, status, sampledAt } = sample ?? {};
  if (!validRelayPool(pool) || (status !== 'failed' && status !== 'ok') ||
      !Number.isSafeInteger(sampledAt) || sampledAt <= 0) return;
  const age = Date.now() - sampledAt;
  if (age >= 0 && age < 30_000) return { pool, status };
}

export async function readRelaySnapshot(source, binding) {
  if (source === undefined) return;
  try {
    const { path, pool } = source;
    const { id, generation, fingerprint } = binding;
    if (!isDeviceId(id) || !Number.isSafeInteger(generation) || generation < 1 ||
        typeof fingerprint !== 'string' || fingerprint.length !== 64 || /[^0-9a-f]/.test(fingerprint) ||
        resolve(path) !== path) return;

    const uid = BigInt(process.getuid());
    const before = await directorySnapshot(path, uid);
    const target = await lstat(path, { bigint: true });
    if (!target.isFile() || target.uid !== uid || (target.mode & 0o7777n) !== 0o600n ||
        target.nlink !== 1n) return;
    const validFile = (info) => info.isFile() && info.dev === target.dev && info.ino === target.ino &&
      info.uid === target.uid && info.mode === target.mode && info.nlink === target.nlink &&
      info.size === target.size && info.mtimeNs === target.mtimeNs && info.ctimeNs === target.ctimeNs;
    if (await realpath(path) !== path) return;
    const sample = await readManifest(path, fileName, 1024, fileError, {
      flatFieldCount: sampleFields.length,
      verifyAfterRead: true,
      validFile,
    });
    const observation = currentRelayObservation(sample);
    const after = await directorySnapshot(path, uid);
    // Only the private parent is isolated from unrelated shared-ancestor writes.
    if (before.some((entry, index) => {
      const current = after[index];
      return entry.dev !== current.dev || entry.ino !== current.ino ||
        entry.mode !== current.mode || entry.uid !== current.uid ||
        (index === before.length - 1 && entry.ctimeNs !== current.ctimeNs);
    })) return;
    if (!validFile(await lstat(path, { bigint: true }))) return;

    if (!hasFields(sample, sampleFields) || sample.schemaVersion !== 1 ||
        sample.id !== id || sample.generation !== generation || sample.fingerprint !== fingerprint ||
        sample.pool !== pool) return;
    if (observation) return { ...observation, sampledAt: sample.sampledAt };
  } catch {
    return undefined;
  }
}
