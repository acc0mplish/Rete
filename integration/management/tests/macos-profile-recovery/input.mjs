import { createHash } from 'node:crypto'
import { closeSync, constants, fstatSync, lstatSync, openSync, readSync, realpathSync } from 'node:fs'
import { dirname, isAbsolute } from 'node:path'
import { validDesktopBuild } from '../../registry/validation.mjs'

const maxBytes = 16 * 1024
const statOptions = { bigint: true }
const stableFields = ['dev', 'ino', 'mode', 'uid', 'gid', 'nlink', 'size', 'mtimeNs', 'ctimeNs']
const profiles = ['agent', 'controller', 'full']
const phases = [['baseline', '0.5.7'], ['restored', '0.5.7'], ['fixed', '0.5.8-local.2']]

function requireValid(condition) {
  if (!condition) throw new Error('Invalid macOS recovery report')
}

function exactKeys(value, keys) {
  return value !== null && typeof value === 'object' &&
    Object.keys(value).length === keys.length && keys.every(key => Object.hasOwn(value, key))
}

export function parseMacRecovery(bytes, expectedSha256) {
  try {
    requireValid(Buffer.isBuffer(bytes) || bytes instanceof Uint8Array)
    requireValid(bytes.length > 0 && bytes.length <= maxBytes && bytes.at(-1) === 10)
    requireValid(typeof expectedSha256 === 'string' && expectedSha256.length === 64 &&
      /^[0-9a-f]+$/.test(expectedSha256))
    requireValid(createHash('sha256').update(bytes).digest('hex') === expectedSha256)

    // Preserve a BOM so JSON.parse rejects it. Malformed UTF-8 must also fail.
    const source = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes)
    const report = JSON.parse(source)
    requireValid(exactKeys(report, ['schemaVersion', 'records']) && report.schemaVersion === 1)
    const { records } = report
    requireValid(Array.isArray(records) && records.length === profiles.length * phases.length)
    for (const [index, record] of records.entries()) {
      const profile = profiles[Math.floor(index / phases.length)]
      const [phase, version] = phases[index % phases.length]
      requireValid(exactKeys(record, ['phase', 'desktopBuild']) && record.phase === phase)
      const { desktopBuild } = record
      requireValid(validDesktopBuild(desktopBuild) && desktopBuild.os === 'macos' &&
        desktopBuild.profile === profile && desktopBuild.version === version &&
        desktopBuild.terminalExcluded === false && desktopBuild.microphoneExcluded === false)
    }

    // JSON.parse already proved the syntax. Count raw member names, consuming
    // entire string tokens so quotes and colons in values cannot add matches.
    // The exact parsed shape accounts for every legitimate member.
    const memberNames = [...source.matchAll(/"(?:[^"\\]|\\[\s\S])*"(\s*:)?/g)]
      .filter(match => match[1] !== undefined)
    requireValid(memberNames.length === 2 + records.length * (2 + 6))
    return records
  } catch {
    throw new Error('Invalid macOS recovery report')
  }
}

function stable(before, after) {
  return stableFields.every(field => before[field] === after[field])
}

function readPinnedFile(path) {
  requireValid(typeof path === 'string' && isAbsolute(path))
  const parent = dirname(path)
  requireValid(realpathSync(parent) === parent && realpathSync(path) === path)
  const directory = lstatSync(parent, statOptions)
  const file = lstatSync(path, statOptions)
  const uid = BigInt(process.geteuid())
  requireValid(directory.isDirectory() && directory.uid === uid && (directory.mode & 0o7777n) === 0o700n)
  requireValid(file.isFile() && file.uid === uid && (file.mode & 0o7777n) === 0o600n &&
    file.nlink === 1n && file.size > 0n && file.size <= BigInt(maxBytes))

  const fd = openSync(path, constants.O_RDONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK)
  try {
    requireValid(stable(file, fstatSync(fd, statOptions)))
    const bytes = Buffer.alloc(Number(file.size) + 1)
    let offset = 0
    while (offset < bytes.length) {
      const read = readSync(fd, bytes, offset, bytes.length - offset, null)
      if (read === 0) break
      offset += read
    }
    requireValid(offset === Number(file.size) && stable(file, fstatSync(fd, statOptions)))
    requireValid(realpathSync(parent) === parent && realpathSync(path) === path &&
      stable(directory, lstatSync(parent, statOptions)) && stable(file, lstatSync(path, statOptions)))
    return bytes.subarray(0, offset)
  } finally {
    closeSync(fd)
  }
}

export function loadMacRecovery(path, expectedSha256) {
  try {
    return parseMacRecovery(readPinnedFile(path), expectedSha256)
  } catch {
    throw new Error('Invalid macOS recovery report')
  }
}
