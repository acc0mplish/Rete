import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';
import { validDesktopBuild, validateReport } from './registry/validation.mjs';

const profiles = new Set(['full', 'controller', 'agent']);
const stringList = (value) =>
  Array.isArray(value) && value.every((item) => typeof item === 'string' && item.length > 0);

function projectBuild(manifest) {
  if (manifest?.schemaVersion !== 1 || !profiles.has(manifest.profile) ||
      !Array.isArray(manifest.boundaries) || !stringList(manifest.profileRouteModules) ||
      !stringList(manifest.excludedRouteModules) || !stringList(manifest.files) ||
      (manifest.excludedModules !== undefined && !stringList(manifest.excludedModules))) {
    throw new Error('Invalid frontend build manifest');
  }
  const { profile, boundaries, profileRouteModules, excludedRouteModules, excludedModules } = manifest;
  const files = new Set(manifest.files);
  function includesModule(module, expectedRoute) {
    const rows = boundaries.filter((row) => row?.module === module);
    const excluded = excludedRouteModules.includes(module);
    const present = expectedRoute && !excluded;
    if (profileRouteModules.includes(module) !== expectedRoute ||
        (excludedModules !== undefined && excludedModules.includes(module) !== excluded) ||
        rows.length !== 1 || rows[0].present !== present || !stringList(rows[0].files) ||
        (rows[0].files.length > 0) !== present || !rows[0].files.every((file) => files.has(file))) {
      throw new Error('Invalid frontend build manifest boundary');
    }
    return present;
  }
  return Object.freeze({
    profile,
    terminal: includesModule('terminal', true),
    clipboard: includesModule('clipboard.text-image', profile !== 'agent'),
  });
}

export async function readFrontendBuild(path) {
  return projectBuild(await readManifest(path, 'module-chunks.json', 1024 * 1024,
    'Invalid frontend build manifest file', { verifyAfterRead: true }));
}

export async function readDesktopBuild(path, os) {
  let build;
  try {
    build = await readManifest(path, 'desktop-build.json', 4096, 'Invalid desktop build manifest file', {
      verifyAfterRead: true,
    });
  } catch {
    throw new Error('Invalid desktop build manifest file');
  }
  if (!validDesktopBuild(build) || build.os !== os) throw new Error('Invalid desktop build manifest');
  return Object.freeze(build);
}

const featureSnapshotFields = ['schemaVersion', 'id', 'generation', 'os', 'version', 'features'];

export async function readFeatureSnapshot(path, binding) {
  const errorMessage = 'Invalid feature snapshot';
  try {
    const { id, generation, os, version } = binding;
    const snapshot = await readManifest(path, 'feature-status.json', 4096, errorMessage, {
      verifyAfterRead: true,
    });
    if (snapshot === null || typeof snapshot !== 'object' || Array.isArray(snapshot) ||
        Object.keys(snapshot).length !== featureSnapshotFields.length ||
        !featureSnapshotFields.every((field) => Object.hasOwn(snapshot, field)) ||
        snapshot.schemaVersion !== 1 || snapshot.id !== id || snapshot.generation !== generation ||
        snapshot.os !== os || snapshot.version !== version) {
      throw new Error(errorMessage);
    }
    const { features } = snapshot;
    validateReport({ id, generation, os, version, features, sequence: 1 });
    Object.freeze(features.modules);
    return Object.freeze(features);
  } catch {
    throw new Error(errorMessage);
  }
}

function matchesReadSnapshot(before, after, length) {
  return after.isFile() && after.dev === before.dev && after.ino === before.ino &&
    after.size === BigInt(length) && after.size === before.size &&
    after.mtimeNs === before.mtimeNs && after.ctimeNs === before.ctimeNs;
}

export async function readManifest(path, name, maxBytes, fileError, {
  flatFieldCount,
  verifyAfterRead = false,
  validFile = (info) => info.isFile(),
} = {}) {
  if (typeof path !== 'string' || !isAbsolute(path) || basename(path) !== name) {
    throw new Error('Invalid reporter configuration');
  }
  const entry = await lstat(path, { bigint: true });
  if (!validFile(entry)) throw new Error(fileError);
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat({ bigint: true });
    if (!validFile(info) || info.dev !== entry.dev || info.ino !== entry.ino ||
        info.size > BigInt(maxBytes)) throw new Error(fileError);
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new Error(fileError);
    if (verifyAfterRead) {
      const afterRead = await file.stat({ bigint: true });
      const currentEntry = await lstat(path, { bigint: true });
      if (!validFile(afterRead) || !validFile(currentEntry) ||
          !matchesReadSnapshot(info, afterRead, length) ||
          !matchesReadSnapshot(info, currentEntry, length)) throw new Error(fileError);
    }
    const source = new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length));
    const manifest = JSON.parse(source);
    // Flat manifests have one colon outside quoted strings per field, including duplicates.
    if (flatFieldCount !== undefined &&
        source.match(/"(?:[^"\\]|\\.)*"|:/gs)?.filter(token => token === ':').length !== flatFieldCount) {
      throw new Error(fileError);
    }
    return manifest;
  } finally {
    await file.close();
  }
}
