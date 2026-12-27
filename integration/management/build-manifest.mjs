import { constants } from 'node:fs';
import { lstat, open } from 'node:fs/promises';
import { basename, isAbsolute } from 'node:path';

const maxBytes = 1024 * 1024;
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
  if (typeof path !== 'string' || !isAbsolute(path) || basename(path) !== 'module-chunks.json') {
    throw new Error('Invalid reporter configuration');
  }
  if (!(await lstat(path)).isFile()) throw new Error('Invalid frontend build manifest file');
  const file = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK);
  try {
    const info = await file.stat();
    if (!info.isFile() || info.size > maxBytes) throw new Error('Invalid frontend build manifest file');
    const buffer = Buffer.alloc(maxBytes + 1);
    let length = 0;
    while (length < buffer.length) {
      const { bytesRead } = await file.read(buffer, length, buffer.length - length, null);
      if (bytesRead === 0) break;
      length += bytesRead;
    }
    if (length > maxBytes) throw new Error('Invalid frontend build manifest file');
    return projectBuild(JSON.parse(new TextDecoder('utf-8', { fatal: true }).decode(buffer.subarray(0, length))));
  } finally {
    await file.close();
  }
}
