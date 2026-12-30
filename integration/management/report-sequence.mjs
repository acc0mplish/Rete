import { randomUUID, X509Certificate } from 'node:crypto';
import { constants } from 'node:fs';
import { link, lstat, open, rename, unlink } from 'node:fs/promises';
import { dirname } from 'node:path';

export const positive = value => Number.isSafeInteger(value) && value > 0;
export const certificateFingerprint = cert =>
  new X509Certificate(cert).fingerprint256.replaceAll(':', '').toLowerCase();

export async function readSequence(path, binding, allowMissing = false) {
  let entry;
  try {
    entry = await lstat(path, { bigint: true });
  } catch (error) {
    if (allowMissing && error.code === 'ENOENT') return null;
    throw error;
  }
  if (!entry.isFile()) throw new Error('Reporter state must be an owner-only regular file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!info.isFile() || info.dev !== entry.dev || info.ino !== entry.ino ||
        (process.getuid && (info.uid !== BigInt(process.getuid()) || (info.mode & 0o077n) !== 0n))) {
      throw new Error('Reporter state must be an owner-only regular file');
    }
    const state = JSON.parse(await file.readFile('utf8'));
    if (state.id !== binding.id || state.generation !== binding.generation ||
        state.fingerprint !== binding.fingerprint || !positive(state.sequence) ||
        !positive(state.sequence + 1)) {
      throw new Error('Invalid reporter state or installation binding');
    }
    return state.sequence;
  } finally {
    await file.close();
  }
}

export async function saveSequence(path, state, init) {
  const temp = path + '.' + randomUUID();
  const file = await open(temp, 'wx', 0o600);
  try {
    try {
      await file.writeFile(JSON.stringify(state) + '\n');
      await file.sync();
    } finally {
      await file.close();
    }
    if (init) await link(temp, path);
    else await rename(temp, path);
    if (process.platform !== 'win32') {
      const directory = await open(dirname(path), 'r');
      try {
        await directory.sync();
      } finally {
        await directory.close();
      }
    }
  } finally {
    await unlink(temp).catch((error) => {
      if (error.code !== 'ENOENT') throw error;
    });
  }
}
