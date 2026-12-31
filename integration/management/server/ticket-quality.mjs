import fs from 'node:fs';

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
    isSafeNonNegativeInteger(entry.lossPermille) &&
    entry.lossPermille <= 1000 &&
    isSafeNonNegativeInteger(entry.fps) &&
    isSafeNonNegativeInteger(entry.width) &&
    isSafeNonNegativeInteger(entry.height) &&
    isValidTarget(entry.target)
  );
}

// Synchronous, bounded read of a regular file. The file is atomically replaced
// by a trusted monitor, so a single open + fstat + read gives a consistent
// snapshot. O_NOFOLLOW rejects symlinks and O_NONBLOCK keeps special files
// from blocking the event loop; st.isFile() rejects non-regular files.
function readSnapshotFile() {
  const file = process.env.RETE_SUPPORT_QUALITY_FILE;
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
