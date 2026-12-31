#!/usr/bin/env node
// Single-shot trusted monitor CLI for support ticket quality telemetry (#166).
//
// Usage:
//   node publish-ticket-quality.mjs <absolute-existing-ticket-db> <site> <owner-id>
//
// Reads one JSON array of complete observations from stdin (<= 1 MiB), opens
// the ticket store, and synchronously publishes the snapshot for the given
// actor scope through createTicketQualityPublisher(). The snapshot path is
// taken from RETE_SUPPORT_QUALITY_FILE. No auth tokens are read or written.

import fs from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { openTicketStore } from './server/ticket-store.mjs';
import { createTicketQualityPublisher } from './server/ticket-quality.mjs';

const MAX_INPUT_BYTES = 1024 * 1024;
const FILE_WRITE_MASK = 0o022; // group/other write bits
const DIR_ACCESS_MASK = 0o077; // any group/other access bits
const SIDECAR_SUFFIXES = ['-wal', '-shm', '-journal'];

function currentUid() {
  return typeof process.getuid === 'function' ? process.getuid() : null;
}

function lstatOrNull(target) {
  try {
    return fs.lstatSync(target);
  } catch (err) {
    if (err && err.code === 'ENOENT') return null;
    throw err;
  }
}

function isOwnedBy(stats, uid) {
  if (uid === null) return true;
  return typeof stats.uid === 'number' && stats.uid === uid;
}

function isSafeRegularFile(stats, uid) {
  if (!stats || !stats.isFile()) return false;
  if (!isOwnedBy(stats, uid)) return false;
  if ((stats.mode & FILE_WRITE_MASK) !== 0) return false;
  return true;
}

function sameInode(a, b) {
  return Boolean(a) && Boolean(b) && a.dev === b.dev && a.ino === b.ino;
}

function canonicalRealpath(target) {
  try {
    return fs.realpathSync(target);
  } catch {
    return null;
  }
}

// Validate every path involved before the ticket database is opened. Paths
// are checked with lstat and resolved with realpathSync so symlinks (including
// symlinked ancestors) are rejected instead of followed.
function validatePaths(dbArg) {
  const rawOutput = process.env.RETE_SUPPORT_QUALITY_FILE;
  if (typeof rawOutput !== 'string' || rawOutput.length === 0) return null;
  if (!path.isAbsolute(dbArg) || !path.isAbsolute(rawOutput)) return null;

  const dbPath = path.resolve(dbArg);
  const outputPath = path.resolve(rawOutput);
  // The publisher consumes the raw env value and openTicketStore receives the
  // raw argument, so reject non-canonical spellings instead of validating a
  // different path than the one that is later written.
  if (dbPath !== dbArg) return null;
  if (outputPath !== rawOutput) return null;
  const sidecarPaths = SIDECAR_SUFFIXES.map((suffix) => `${dbPath}${suffix}`);

  if (outputPath === dbPath) return null;
  if (sidecarPaths.includes(outputPath)) return null;

  const uid = currentUid();

  const dbStats = lstatOrNull(dbPath);
  if (!isSafeRegularFile(dbStats, uid)) return null;
  if (canonicalRealpath(dbPath) !== dbPath) return null;

  const sidecarStats = [];
  for (const sidecarPath of sidecarPaths) {
    const stats = lstatOrNull(sidecarPath);
    if (stats === null) continue;
    if (!isSafeRegularFile(stats, uid)) return null;
    sidecarStats.push(stats);
  }

  const outputDir = path.dirname(outputPath);
  if (outputDir === outputPath) return null;
  const dirStats = lstatOrNull(outputDir);
  if (!dirStats || !dirStats.isDirectory()) return null;
  if (!isOwnedBy(dirStats, uid)) return null;
  if ((dirStats.mode & DIR_ACCESS_MASK) !== 0) return null;
  if (canonicalRealpath(outputDir) !== outputDir) return null;

  const outputStats = lstatOrNull(outputPath);
  if (outputStats !== null) {
    if (!isSafeRegularFile(outputStats, uid)) return null;
    if (outputStats.nlink !== 1) return null;
    if (sameInode(outputStats, dbStats)) return null;
    for (const stats of sidecarStats) {
      if (sameInode(outputStats, stats)) return null;
    }
  }

  return { dbPath, outputPath };
}

// Synchronous bounded read of stdin: at most MAX_INPUT_BYTES are accepted,
// and one extra byte is read to detect oversized input. Returns null when
// the input exceeds the limit.
function readStdinBounded() {
  const buffer = Buffer.alloc(MAX_INPUT_BYTES + 1);
  let total = 0;
  while (total < buffer.length) {
    let read;
    try {
      read = fs.readSync(0, buffer, total, buffer.length - total, null);
    } catch (err) {
      if (err && (err.code === 'EAGAIN' || err.code === 'EINTR')) continue;
      if (err && err.code === 'EOF') break;
      throw err;
    }
    if (read === 0) break;
    total += read;
  }
  if (total > MAX_INPUT_BYTES) return null;
  return buffer.toString('utf8', 0, total);
}

// Returns the parsed array, or null when the input is empty, malformed, or
// not a JSON array. An explicit [] is a valid session end and returns [].
function parseEntries(text) {
  if (text.length === 0) return null;
  let parsed;
  try {
    parsed = JSON.parse(text);
  } catch {
    return null;
  }
  return Array.isArray(parsed) ? parsed : null;
}

function reportFailure(code) {
  process.stderr.write(`failed: ${code}\n`);
  return 1;
}

function main() {
  const args = process.argv.slice(2);
  if (args.length !== 3) return reportFailure('usage');
  const [dbArg, site, ownerId] = args;
  if (site.trim().length === 0 || ownerId.trim().length === 0) return reportFailure('usage');

  let paths;
  try {
    paths = validatePaths(dbArg);
  } catch {
    paths = null;
  }
  if (paths === null) return reportFailure('invalid-paths');

  let entries = null;
  try {
    const text = readStdinBounded();
    if (text !== null) entries = parseEntries(text);
  } catch {
    entries = null;
  }

  let store;
  try {
    store = openTicketStore({ filename: paths.dbPath, site });
  } catch {
    return reportFailure('store-unavailable');
  }

  let failure = null;
  try {
    const publisher = createTicketQualityPublisher(store, { id: ownerId, site });
    if (entries === null) {
      // Malformed or empty input still clears the snapshot by publishing [].
      try {
        publisher.publish([]);
      } catch {
        // Best-effort clear; invalid input still fails the run.
      }
      failure = 'invalid-input';
    } else {
      let published = false;
      try {
        published = publisher.publish(entries) === true;
      } catch {
        try {
          publisher.publish([]);
        } catch {
          // Best-effort clear after an unexpected publisher failure.
        }
      }
      if (!published) failure = 'publish-failed';
    }
  } catch {
    failure = 'error';
  } finally {
    try {
      store.close();
    } catch {
      if (failure === null) failure = 'close-failed';
    }
  }

  if (failure !== null) return reportFailure(failure);
  process.stdout.write('published\n');
  return 0;
}

function isMainModule() {
  if (typeof process.argv[1] !== 'string' || process.argv[1].length === 0) return false;
  try {
    const entry = fs.realpathSync(process.argv[1]);
    const self = fs.realpathSync(fileURLToPath(import.meta.url));
    return entry === self;
  } catch {
    return false;
  }
}

if (isMainModule()) {
  process.exitCode = main();
}
