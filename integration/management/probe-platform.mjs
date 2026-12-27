import { stat, statfs } from 'node:fs/promises';
import { isAbsolute } from 'node:path';

const bytesPerMiB = 1024n * 1024n;

export async function validatePreflightProbe(value) {
  const invalid = () => new Error('Invalid reporter preflightProbe configuration');
  if (value === null || typeof value !== 'object' || Array.isArray(value) ||
      Reflect.ownKeys(value).length !== 2 ||
      !Object.hasOwn(value, 'directory') || !Object.hasOwn(value, 'requiredMiB')) {
    throw invalid();
  }
  const { directory, requiredMiB } = value;
  if (typeof directory !== 'string' || !isAbsolute(directory) ||
      !Number.isSafeInteger(requiredMiB) || requiredMiB < 1 || requiredMiB > 1048576) {
    throw invalid();
  }
  const info = await stat(directory).catch(() => null);
  if (!info?.isDirectory()) throw invalid();
  return { directory, requiredMiB };
}

export async function probePlatform(os, { directory, requiredMiB }, {
  arch = process.arch, session = process.env.XDG_SESSION_TYPE, readSpace = statfs,
} = {}) {
  let space = 'unknown';
  try {
    const { bavail, bsize } = await readSpace(directory, { bigint: true });
    if (bavail >= 0n && bsize > 0n) {
      space = bavail * bsize >= BigInt(requiredMiB) * bytesPerMiB ? 'enough' : 'insufficient';
    }
  } catch {
    // An unavailable measurement does not prevent reporting.
  }
  const common = { arch: arch === 'x64' || arch === 'arm64' ? arch : 'other', requiredMiB, space };
  switch (os) {
    case 'windows':
      return { ...common, install: 'unknown', service: 'unknown', tray: 'unknown', session: 'unknown' };
    case 'macos':
      return { ...common, screen: 'unknown', input: 'unknown' };
    case 'linux':
      return {
        ...common, session: session === 'x11' || session === 'wayland' ? session : 'unknown',
        capture: 'unknown', input: 'unknown',
      };
    default:
      throw new Error('Unsupported operating system');
  }
}
