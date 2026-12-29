import { constants } from 'node:fs';
import { lstat, realpath } from 'node:fs/promises';
import { basename, dirname, isAbsolute, resolve } from 'node:path';
import { readManifest } from './build-manifest.mjs';
import { isDeviceId } from './registry/validation.mjs';

export function supportsPrivateSnapshots() {
  return typeof process.getuid === 'function' && Boolean(constants.O_NOFOLLOW && constants.O_NONBLOCK);
}

export function isCanonicalAbsolutePath(path) {
  return typeof path === 'string' && !path.includes('\0') && isAbsolute(path) && resolve(path) === path;
}

export function isSnapshotPath(path, name) {
  return isCanonicalAbsolutePath(path) && basename(path) === name;
}

export function validSnapshotBinding({ id, generation, fingerprint }) {
  return isDeviceId(id) && Number.isSafeInteger(generation) && generation >= 1 &&
    typeof fingerprint === 'string' && fingerprint.length === 64 && !/[^0-9a-f]/.test(fingerprint);
}

export function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Reflect.ownKeys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

async function directorySnapshot(path, uid, fileError) {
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

export async function readPrivateSnapshot(path, fileName, fieldCount, fileError) {
  if (!supportsPrivateSnapshots() || !isSnapshotPath(path, fileName)) return;
  const uid = BigInt(process.getuid());
  const before = await directorySnapshot(path, uid, fileError);
  const target = await lstat(path, { bigint: true });
  if (!target.isFile() || target.uid !== uid || (target.mode & 0o7777n) !== 0o600n ||
      target.nlink !== 1n) return;
  const validFile = (info) => info.isFile() && info.dev === target.dev && info.ino === target.ino &&
    info.uid === target.uid && info.mode === target.mode && info.nlink === target.nlink &&
    info.size === target.size && info.mtimeNs === target.mtimeNs && info.ctimeNs === target.ctimeNs;
  if (await realpath(path) !== path) return;
  const sample = await readManifest(path, fileName, 1024, fileError, {
    flatFieldCount: fieldCount,
    verifyAfterRead: true,
    validFile,
  });
  const after = await directorySnapshot(path, uid, fileError);
  // Only the private parent is isolated from unrelated shared-ancestor writes.
  if (before.some((entry, index) => {
    const current = after[index];
    return entry.dev !== current.dev || entry.ino !== current.ino ||
      entry.mode !== current.mode || entry.uid !== current.uid ||
      (index === before.length - 1 && entry.ctimeNs !== current.ctimeNs);
  })) return;
  if (!validFile(await lstat(path, { bigint: true }))) return;
  return sample;
}
