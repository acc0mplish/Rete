import fs from 'node:fs';
import path from 'node:path';
import { randomBytes } from 'node:crypto';

const MAX_SNAPSHOT_BYTES = 1024 * 1024;
const FRESH_WINDOW_MS = 15000;
const CODECS = new Set(['av1', 'h265', 'h264', 'av1High', 'riv']);

const ENTRY_KEYS = [
  'ticketId',
  'version',
  'ownerId',
  'site',
  'sessionId',
  'observedAt',
  'codec',
  'rttMs',
  'lossPermille',
  'fps',
  'width',
  'height',
  'target',
];
const TARGET_KEYS = ['codec', 'fps'];
const SCOPE_KEYS = ['ticketId', 'ownerId', 'site', 'version', 'sessionId'];

function noSample() {
  return { sample: null };
}

function notFound() {
  return Object.assign(new Error('not-found'), { status: 404 });
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasExactKeys(value, keys) {
  const actual = Object.keys(value);
  if (actual.length !== keys.length) return false;
  return keys.every((key) => Object.prototype.hasOwnProperty.call(value, key));
}

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

function isSafeNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function isValidCodec(value) {
  return typeof value === 'string' && CODECS.has(value);
}

function isValidTarget(value) {
  if (value === null) return true;
  if (!isPlainObject(value) || !hasExactKeys(value, TARGET_KEYS)) return false;
  return isValidCodec(value.codec) && isSafeNonNegativeInteger(value.fps);
}

function isValidEntry(entry) {
  if (!isPlainObject(entry) || !hasExactKeys(entry, ENTRY_KEYS)) return false;
  return (
    isIdentifier(entry.ticketId) &&
    isSafeNonNegativeInteger(entry.version) &&
    isIdentifier(entry.ownerId) &&
    isIdentifier(entry.site) &&
    isIdentifier(entry.sessionId) &&
    isSafeNonNegativeInteger(entry.observedAt) &&
    isValidCodec(entry.codec) &&
    isSafeNonNegativeInteger(entry.rttMs) &&
    (entry.lossPermille === null ||
      (isSafeNonNegativeInteger(entry.lossPermille) && entry.lossPermille <= 1000)) &&
    isSafeNonNegativeInteger(entry.fps) &&
    isSafeNonNegativeInteger(entry.width) &&
    isSafeNonNegativeInteger(entry.height) &&
    isValidTarget(entry.target)
  );
}

// Stricter publisher-side rules matching the UI's validation. Existing entries
// written before these rules remain readable; measured fps 0 is allowed.
function isPublishableEntry(entry) {
  if (!isValidEntry(entry)) return false;
  if (entry.sessionId.length > 200) return false;
  if (entry.observedAt === 0) return false;
  if (entry.width === 0 || entry.height === 0) return false;
  if (entry.target !== null && entry.target.fps === 0) return false;
  return true;
}

// Synchronous, bounded read of a regular file. The file is atomically replaced
// by a trusted monitor, so a single open + fstat + read gives a consistent
// snapshot. O_NOFOLLOW rejects symlinks and O_NONBLOCK keeps special files
// from blocking the event loop; st.isFile() rejects non-regular files.
function readSnapshotPath(file) {
  if (typeof file !== 'string' || file.length === 0) return null;

  let fd;
  try {
    const flags =
      fs.constants.O_RDONLY |
      (fs.constants.O_NOFOLLOW ?? 0) |
      (fs.constants.O_NONBLOCK ?? 0) |
      (fs.constants.O_CLOEXEC ?? 0);
    fd = fs.openSync(file, flags);
    const stats = fs.fstatSync(fd);
    if (!stats.isFile()) return null;
    if (stats.size > MAX_SNAPSHOT_BYTES) return null;

    const capacity = Math.min(stats.size + 1, MAX_SNAPSHOT_BYTES + 1);
    const buffer = Buffer.alloc(capacity);
    let total = 0;
    while (total < buffer.length) {
      const read = fs.readSync(fd, buffer, total, buffer.length - total, total);
      if (read === 0) break;
      total += read;
    }
    if (total > MAX_SNAPSHOT_BYTES) return null;

    const text = buffer.toString('utf8', 0, total);
    const parsed = JSON.parse(text);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  } finally {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures on an already unusable descriptor.
      }
    }
  }
}

function readSnapshotFile() {
  return readSnapshotPath(process.env.RETE_SUPPORT_QUALITY_FILE);
}

// Read the current snapshot for the publisher. A missing file starts empty;
// any unreadable, malformed, oversized, or duplicate-bearing file fails closed
// so existing entries are never clobbered.
function readExistingSnapshot(file) {
  let stats;
  try {
    stats = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    return null;
  }
  if (!stats.isFile() || stats.size > MAX_SNAPSHOT_BYTES) return null;

  const snapshot = readSnapshotPath(file);
  if (snapshot === null) return null;

  const seen = new Set();
  for (const entry of snapshot) {
    if (!isValidEntry(entry)) return null;
    if (seen.has(entry.ticketId)) return null;
    seen.add(entry.ticketId);
  }
  return snapshot;
}

function copyEntry(entry) {
  return {
    ticketId: entry.ticketId,
    version: entry.version,
    ownerId: entry.ownerId,
    site: entry.site,
    sessionId: entry.sessionId,
    observedAt: entry.observedAt,
    codec: entry.codec,
    rttMs: entry.rttMs,
    lossPermille: entry.lossPermille,
    fps: entry.fps,
    width: entry.width,
    height: entry.height,
    target: entry.target === null
      ? null
      : { codec: entry.target.codec, fps: entry.target.fps },
  };
}

function isValidScope(scope) {
  if (!isPlainObject(scope)) return false;
  for (const key of SCOPE_KEYS) {
    if (!Object.prototype.hasOwnProperty.call(scope, key)) return false;
  }
  return (
    isIdentifier(scope.ticketId) &&
    isIdentifier(scope.ownerId) &&
    isIdentifier(scope.site) &&
    isSafeNonNegativeInteger(scope.version) &&
    isIdentifier(scope.sessionId)
  );
}

// Write a private (0600) temporary file beside the target, fsync it, then
// atomically rename it into place. Returns false on any failure or if the
// serialized snapshot would exceed the reader's 1 MiB limit.
function writeSnapshotAtomic(file, entries) {
  const json = JSON.stringify(entries);
  if (Buffer.byteLength(json, 'utf8') > MAX_SNAPSHOT_BYTES) return false;

  const dir = path.dirname(file);
  const nonce = randomBytes(6).toString('hex');
  const tmp = path.join(dir, `.${path.basename(file)}.${process.pid}.${nonce}.tmp`);
  const flags =
    fs.constants.O_WRONLY |
    fs.constants.O_CREAT |
    fs.constants.O_EXCL |
    (fs.constants.O_NOFOLLOW ?? 0) |
    (fs.constants.O_CLOEXEC ?? 0);

  let fd;
  let created = false;
  try {
    fd = fs.openSync(tmp, flags, 0o600);
    created = true;
    fs.fchmodSync(fd, 0o600);
    fs.writeFileSync(fd, json, 'utf8');
    fs.fsyncSync(fd);
    const closing = fd;
    fd = undefined;
    fs.closeSync(closing);
    fs.renameSync(tmp, file);
    try {
      const dirFd = fs.openSync(dir, fs.constants.O_RDONLY | (fs.constants.O_CLOEXEC ?? 0));
      try {
        fs.fsyncSync(dirFd);
      } finally {
        fs.closeSync(dirFd);
      }
    } catch {
      // Directory fsync is best-effort; the rename already succeeded.
    }
    return true;
  } catch {
    if (fd !== undefined) {
      try {
        fs.closeSync(fd);
      } catch {
        // Ignore close failures on an unusable descriptor.
      }
    }
    if (created) {
      try {
        fs.unlinkSync(tmp);
      } catch {
        // Ignore cleanup failures.
      }
    }
    return false;
  }
}

function resolveNow(now) {
  let value;
  if (typeof now === 'function') {
    try {
      value = now();
    } catch {
      return null;
    }
  } else {
    value = now;
  }
  return isSafeNonNegativeInteger(value) ? value : null;
}

export function readTicketQuality(store, actor, body, now = Date.now) {
  if (!isPlainObject(actor) || !isIdentifier(actor.id) || !isIdentifier(actor.site)) {
    throw notFound();
  }
  if (
    !isPlainObject(body) ||
    body.action !== 'quality' ||
    !isIdentifier(body.id) ||
    !isSafeNonNegativeInteger(body.version)
  ) {
    throw notFound();
  }

  let items;
  try {
    const result = store && typeof store.advisor === 'function'
      ? store.advisor(actor, { action: 'list' })
      : undefined;
    items = result && result.items;
  } catch {
    throw notFound();
  }
  if (!Array.isArray(items)) throw notFound();

  const matches = items.filter((item) => {
    if (!isPlainObject(item)) return false;
    if (item.id !== body.id) return false;
    if (item.state !== 'active') return false;
    if (item.ownerId !== actor.id) return false;
    if (item.version !== body.version) return false;
    const permissions = item.permissions;
    if (!isPlainObject(permissions) || permissions.allowViewScreen !== true) return false;
    return true;
  });
  if (matches.length !== 1) throw notFound();

  const ticket = matches[0];
  const nowMs = resolveNow(now);
  if (nowMs === null) return noSample();

  const snapshot = readSnapshotFile();
  if (snapshot === null) return noSample();

  for (const entry of snapshot) {
    if (!isValidEntry(entry)) return noSample();
  }

  const candidates = snapshot.filter((entry) => entry.ticketId === ticket.id);
  if (candidates.length !== 1) return noSample();

  const entry = candidates[0];
  if (entry.version !== ticket.version) return noSample();
  if (entry.ownerId !== actor.id) return noSample();
  if (entry.site !== actor.site) return noSample();

  // Epoch ms. Future observations are rejected; stale observations (age at or
  // beyond the freshness window) yield no sample.
  if (entry.observedAt > nowMs) return noSample();
  if (nowMs - entry.observedAt >= FRESH_WINDOW_MS) return noSample();

  return {
    sample: {
      sessionId: entry.sessionId,
      observedAt: entry.observedAt,
      codec: entry.codec,
      rttMs: entry.rttMs,
      lossPermille: entry.lossPermille,
      fps: entry.fps,
      width: entry.width,
      height: entry.height,
      target: entry.target === null
        ? null
        : { codec: entry.target.codec, fps: entry.target.fps },
    },
  };
}

// Trusted single-writer local monitor for RETE_SUPPORT_QUALITY_FILE.
// publish() accepts only exact validated entries that are neither future nor
// already stale, refuses to overwrite a different scope (owner/site/version/
// session) or move observedAt backwards without an explicit withdraw(), and
// preserves every other ticket's entry. withdraw() removes an entry only when
// the full scope matches. Neither method throws.
export function createQualityPublisher(file, now = Date.now) {
  const enabled = typeof file === 'string' && file.length > 0;

  function publish(entry) {
    if (!enabled) return false;
    try {
      if (!isPublishableEntry(entry)) return false;
      const nowMs = resolveNow(now);
      if (nowMs === null) return false;
      if (entry.observedAt > nowMs) return false;
      if (nowMs - entry.observedAt >= FRESH_WINDOW_MS) return false;

      const existing = readExistingSnapshot(file);
      if (existing === null) return false;

      const next = copyEntry(entry);
      const index = existing.findIndex((item) => item.ticketId === next.ticketId);
      let entries;
      if (index === -1) {
        entries = existing.concat([next]);
      } else {
        const current = existing[index];
        if (
          current.sessionId !== next.sessionId ||
          current.ownerId !== next.ownerId ||
          current.site !== next.site ||
          current.version !== next.version
        ) {
          return false;
        }
        if (next.observedAt < current.observedAt) return false;
        entries = existing.slice();
        entries[index] = next;
      }

      entries.sort((a, b) => (a.ticketId < b.ticketId ? -1 : a.ticketId > b.ticketId ? 1 : 0));
      return writeSnapshotAtomic(file, entries);
    } catch {
      return false;
    }
  }

  function withdraw(scope) {
    if (!enabled) return false;
    try {
      if (!isValidScope(scope)) return false;
      const existing = readExistingSnapshot(file);
      if (existing === null) return false;

      const index = existing.findIndex((item) => item.ticketId === scope.ticketId);
      if (index === -1) return false;
      const current = existing[index];
      if (
        current.ownerId !== scope.ownerId ||
        current.site !== scope.site ||
        current.version !== scope.version ||
        current.sessionId !== scope.sessionId
      ) {
        return false;
      }

      const entries = existing.slice(0, index).concat(existing.slice(index + 1));
      return writeSnapshotAtomic(file, entries);
    } catch {
      return false;
    }
  }

  return { publish, withdraw };
}
