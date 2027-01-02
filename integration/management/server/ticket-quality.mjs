import crypto from 'node:crypto';
import fs from 'node:fs';
import path from 'node:path';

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

// Public samples never expose the trusted host session identifier. The local
// private snapshot keeps the raw identifier for exact session binding checks.
function publicSessionId(entry) {
  return crypto
    .createHash('sha256')
    .update(JSON.stringify([
      'ticket-quality-v1',
      entry.site,
      entry.ownerId,
      entry.ticketId,
      entry.version,
      entry.sessionId,
    ]))
    .digest('hex');
}

// The store is the only source of truth for the currently confirmed, connected
// host session. Missing proof, a throw, or a malformed answer fails closed.
function trustedSession(store, actor, ticketId, version) {
  if (!store) return null;
  let value;
  try {
    if (typeof store.confirmedSession !== 'function') return null;
    value = store.confirmedSession(actor, ticketId, version);
  } catch {
    return null;
  }
  return isIdentifier(value) ? value : null;
}

// Exact keys make lossPermille required, while an explicit JSON null is
// accepted (observed, no loss figure available). A missing key is rejected.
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

// Stricter publisher-side rules for incremental publishing. Existing entries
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
function readSnapshotFile(file) {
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

// Read the current snapshot for the incremental publisher. A missing file
// starts empty; any unreadable, malformed, oversized, symlinked, non-regular,
// non-private, or duplicate-bearing file fails closed so existing entries are
// never clobbered.
function readExistingSnapshot(file) {
  let stats;
  try {
    stats = fs.lstatSync(file);
  } catch (error) {
    if (error && error.code === 'ENOENT') return [];
    return null;
  }
  if (stats.isSymbolicLink() || !stats.isFile()) return null;
  if ((stats.mode & 0o077) !== 0) return null;
  if (stats.size > MAX_SNAPSHOT_BYTES) return null;

  const snapshot = readSnapshotFile(file);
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

  const confirmedSession = trustedSession(
    store,
    { id: actor.id, site: actor.site },
    ticket.id,
    ticket.version,
  );
  if (confirmedSession === null) return noSample();

  const snapshot = readSnapshotFile(process.env.RETE_SUPPORT_QUALITY_FILE);
  if (snapshot === null) return noSample();

  for (const entry of snapshot) {
    if (!isValidEntry(entry)) return noSample();
  }

  const candidates = snapshot.filter((entry) => entry.ticketId === ticket.id);
  if (candidates.length !== 1) return noSample();

  const entry = candidates[0];
  if (entry.version !== ticket.version) return noSample();
  if (ticket.sessionId !== undefined && entry.sessionId !== ticket.sessionId) return noSample();
  if (entry.sessionId !== confirmedSession) return noSample();
  if (entry.ownerId !== actor.id) return noSample();
  if (entry.site !== actor.site) return noSample();

  // Epoch ms. Future observations are rejected; stale observations (age at or
  // beyond the freshness window) yield no sample.
  if (entry.observedAt > nowMs) return noSample();
  if (nowMs - entry.observedAt >= FRESH_WINDOW_MS) return noSample();

  return {
    sample: {
      sessionId: publicSessionId(entry),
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

const WRITE_FLAGS =
  fs.constants.O_WRONLY |
  fs.constants.O_CREAT |
  fs.constants.O_EXCL |
  (fs.constants.O_NOFOLLOW ?? 0) |
  (fs.constants.O_CLOEXEC ?? 0);

// Shared atomic writer: exclusive private (0600) temp file beside the target,
// fsync, then rename over the snapshot; directory fsync is best-effort. The
// temp file is always cleaned up on failure. Returns true on success, or
// throws (when throwOnError) / returns false on failure; the prior snapshot
// stays intact unless the final rename succeeded.
function writeSnapshotText(file, text, throwOnError) {
  const payload = Buffer.from(text, 'utf8');
  if (payload.length > MAX_SNAPSHOT_BYTES) {
    if (throwOnError) throw new Error('quality snapshot exceeds maximum size');
    return false;
  }

  const dir = path.dirname(file);
  const base = path.basename(file);
  for (let attempt = 0; attempt < 8; attempt += 1) {
    const tmp = path.join(dir, `.${base}.${process.pid}.${crypto.randomBytes(12).toString('hex')}.tmp`);
    let fd;
    let created = false;
    let renamed = false;
    try {
      try {
        fd = fs.openSync(tmp, WRITE_FLAGS, 0o600);
      } catch (err) {
        if (err && err.code === 'EEXIST') continue;
        throw err;
      }
      created = true;
      try {
        fs.fchmodSync(fd, 0o600);
      } catch {
        // Mode is already constrained by the 0600 create mode.
      }
      let offset = 0;
      while (offset < payload.length) {
        const written = fs.writeSync(fd, payload, offset, payload.length - offset);
        if (!(written > 0)) throw new Error('short write while publishing quality snapshot');
        offset += written;
      }
      fs.fsyncSync(fd);
      // Consume descriptor ownership before closing so a throwing closeSync
      // cannot cause the catch block to close the same numeric descriptor again.
      const closingFd = fd;
      fd = undefined;
      fs.closeSync(closingFd);
      fs.renameSync(tmp, file);
      renamed = true;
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
    } catch (err) {
      if (fd !== undefined) {
        const closingFd = fd;
        fd = undefined;
        try {
          fs.closeSync(closingFd);
        } catch {
          // Descriptor is already unusable; preserve the original failure.
        }
      }
      if (created && !renamed) {
        try {
          fs.unlinkSync(tmp);
        } catch {
          // Best-effort cleanup of the exclusive temp file.
        }
      }
      if (throwOnError) throw err;
      return false;
    }
  }
  if (throwOnError) throw new Error('could not create exclusive quality snapshot temp file');
  return false;
}

function collectRoster(store, actor) {
  try {
    const result = store.advisor(actor, { action: 'list' });
    const items = result && result.items;
    return Array.isArray(items) ? items : null;
  } catch {
    return null;
  }
}

// Mirrors the predicate used by readTicketQuality for the current assignment.
function matchesAssignment(item, entry, actorId, confirmedSession) {
  if (!isIdentifier(confirmedSession)) return false;
  if (entry.sessionId !== confirmedSession) return false;
  if (!isPlainObject(item)) return false;
  if (item.id !== entry.ticketId) return false;
  if (item.state !== 'active') return false;
  if (item.ownerId !== actorId) return false;
  if (item.version !== entry.version) return false;
  if (item.sessionId !== undefined && item.sessionId !== entry.sessionId) return false;
  const permissions = item.permissions;
  return isPlainObject(permissions) && permissions.allowViewScreen === true;
}

// Returns the serialized snapshot when every entry is valid and still owned by
// this actor, or null when the publish must be rejected.
function validateSnapshot(entries, store, rosterActor, actorId, actorSite, now) {
  if (!Array.isArray(entries)) return null;

  // Validate the original entries first so values JSON would coerce or drop
  // (NaN, infinity, undefined-valued extra keys, functions, bigints) are
  // rejected rather than silently accepted after serialization.
  const rawIds = new Set();
  for (const entry of entries) {
    if (!isValidEntry(entry)) return null;
    if (rawIds.has(entry.ticketId)) return null;
    rawIds.add(entry.ticketId);
  }

  let text;
  try {
    text = JSON.stringify(entries);
  } catch {
    return null;
  }
  if (typeof text !== 'string') return null;

  // Validate the exact serialized representation, parsed once into inert
  // plain JSON data, so getters/toJSON cannot smuggle invalid entries past
  // validation. `entries` itself must not be inspected after serialization.
  let serialized;
  try {
    serialized = JSON.parse(text);
  } catch {
    return null;
  }
  if (!Array.isArray(serialized)) return null;

  const seenIds = new Set();
  for (const entry of serialized) {
    if (!isValidEntry(entry)) return null;
    if (seenIds.has(entry.ticketId)) return null;
    seenIds.add(entry.ticketId);
  }

  if (Buffer.byteLength(text, 'utf8') > MAX_SNAPSHOT_BYTES) return null;
  if (serialized.length === 0) return '[]';

  const nowMs = resolveNow(now);
  if (nowMs === null) return null;

  const items = collectRoster(store, rosterActor);
  if (items === null) return null;

  for (const entry of serialized) {
    if (entry.ownerId !== actorId) return null;
    if (entry.site !== actorSite) return null;
    if (entry.observedAt > nowMs) return null;
    if (nowMs - entry.observedAt >= FRESH_WINDOW_MS) return null;

    const confirmedSession = trustedSession(
      store,
      rosterActor,
      entry.ticketId,
      entry.version,
    );
    if (confirmedSession === null) return null;
    if (entry.sessionId !== confirmedSession) return null;

    let matches = 0;
    for (const item of items) {
      if (matchesAssignment(item, entry, actorId, confirmedSession)) matches += 1;
    }
    if (matches !== 1) return null;
  }

  return text;
}

// Batch publisher (upstream API). Mode and single-writer contract below apply.
//
// Single-writer contract: one process, acting for one actor (one site/actor
// pair), is the sole trusted writer of the RETE_SUPPORT_QUALITY_FILE path. No
// lock is taken; readers rely on the writer replacing the whole snapshot via an
// exclusive temp file (mode 0600, random sibling name) followed by an atomic
// rename. Two publishers sharing one path could overwrite each other's
// snapshots, and entries from another site/actor are rejected by validation.
// The file path comes only from RETE_SUPPORT_QUALITY_FILE; this is not exposed
// through any web write endpoint and never invents metrics.
//
// publish(entries) replaces the previous snapshot with the complete `entries`
// array (an empty array closes/clears the session). It returns true when the
// snapshot was written and false when validation failed; on validation failure
// the stale snapshot is atomically replaced with an empty array. Filesystem
// failures throw after the temporary file has been cleaned up.
//
// The batch publisher (createTicketQualityPublisher) and the incremental
// publisher (createQualityPublisher) are mutually exclusive writers for the
// same file: batch replaces the whole list, incremental merges one ticket at a
// time from an existing snapshot. Never run both against one path.
export function createTicketQualityPublisher(store, actor, now = Date.now) {
  if (!isPlainObject(actor) || !isIdentifier(actor.id) || !isIdentifier(actor.site)) {
    throw new TypeError('createTicketQualityPublisher requires an actor with id and site');
  }
  if (!store || typeof store.advisor !== 'function') {
    throw new TypeError('createTicketQualityPublisher requires a store with advisor()');
  }

  const actorId = actor.id;
  const actorSite = actor.site;
  const rosterActor = { id: actorId, site: actorSite };

  return {
    publish(entries) {
      const file = process.env.RETE_SUPPORT_QUALITY_FILE;
      if (typeof file !== 'string' || file.length === 0) return false;

      const text = validateSnapshot(entries, store, rosterActor, actorId, actorSite, now);
      if (text !== null) {
        writeSnapshotText(file, text, true);
        return true;
      }

      // Failed validation must not leave a previous, now-stale snapshot
      // readable. Replacing it with [] is atomic and keeps the file valid.
      writeSnapshotText(file, '[]', true);
      return false;
    },
  };
}

// Incremental publisher: merges one ticket's entry into the existing snapshot
// for `file`, leaving every other ticket untouched. Unlike the batch publisher,
// any failure (invalid entry, stale/future observation, unreadable/untrusted
// existing file, regressive or foreign replacement, write error) leaves the
// prior snapshot unchanged. Neither method throws.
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
      if (!isPublishableEntry(next)) return false;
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
      return writeSnapshotText(file, JSON.stringify(entries), false);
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
      return writeSnapshotText(file, JSON.stringify(entries), false);
    } catch {
      return false;
    }
  }

  return { publish, withdraw };
}
