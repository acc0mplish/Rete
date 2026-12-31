// Stream ingestion for a trusted ticket-quality monitor.
//
// Each LF-terminated line is a UTF-8 JSON array: [] withdraws the fixed scope
// and [entry] publishes one observation for it. Every malformed, oversized,
// out-of-scope, or regressing record is terminal. The snapshot is cleared at
// startup and again in finally, including for empty, failed, and partial input.

import { TextDecoder } from 'node:util';

const MAX_LINE_BYTES = 16384;
const SCOPE_FIELDS = ['ticketId', 'ownerId', 'site', 'version', 'sessionId'];

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function hasOwn(value, key) {
  return Object.prototype.hasOwnProperty.call(value, key);
}

function isIdentifier(value) {
  return typeof value === 'string' && value.length > 0 && value.length <= 1024;
}

function isSafeNonNegativeInteger(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function captureScope(scope) {
  if (!isPlainObject(scope)) return null;
  for (const key of SCOPE_FIELDS) {
    if (!hasOwn(scope, key)) return null;
  }
  if (
    !isIdentifier(scope.ticketId) ||
    !isIdentifier(scope.ownerId) ||
    !isIdentifier(scope.site) ||
    !isSafeNonNegativeInteger(scope.version) ||
    !isIdentifier(scope.sessionId)
  ) {
    return null;
  }
  return Object.freeze({
    ticketId: scope.ticketId,
    version: scope.version,
    ownerId: scope.ownerId,
    site: scope.site,
    sessionId: scope.sessionId,
  });
}

function matchesScope(entry, scope) {
  return SCOPE_FIELDS.every((key) => hasOwn(entry, key) && entry[key] === scope[key]);
}

function clearSnapshot(publisher) {
  try {
    return publisher.publish([]) === true;
  } catch {
    return false;
  }
}

// Returns { entries, observedAt } for a valid record, with observedAt null for
// a withdrawal, or null for any malformed or out-of-scope line.
function parseRecord(bytes, decoder, scope) {
  let parsed;
  try {
    parsed = JSON.parse(decoder.decode(bytes));
  } catch {
    return null;
  }
  if (!Array.isArray(parsed)) return null;
  if (parsed.length === 0) return { entries: parsed, observedAt: null };
  if (parsed.length !== 1) return null;

  const entry = parsed[0];
  if (!isPlainObject(entry) || !matchesScope(entry, scope)) return null;
  if (!isSafeNonNegativeInteger(entry.observedAt)) return null;
  return { entries: parsed, observedAt: entry.observedAt };
}

export async function consumeQualityStream(options = {}) {
  const { input, publisher, scope } = options ?? {};
  if (!publisher || typeof publisher.publish !== 'function') return false;

  let ok = false;
  try {
    if (!clearSnapshot(publisher)) return false;
    const expectedScope = captureScope(scope);
    if (expectedScope === null) return false;

    const line = Buffer.alloc(MAX_LINE_BYTES);
    const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });
    let used = 0;
    let lastObservedAt = null;
    let failed = false;

    for await (const piece of input) {
      let chunk;
      if (Buffer.isBuffer(piece)) {
        chunk = piece;
      } else if (piece instanceof Uint8Array) {
        chunk = Buffer.from(piece.buffer, piece.byteOffset, piece.byteLength);
      } else {
        failed = true;
        break;
      }

      let offset = 0;
      while (offset < chunk.length) {
        const newline = chunk.indexOf(0x0a, offset);
        if (newline === -1) {
          const size = chunk.length - offset;
          if (used + size > MAX_LINE_BYTES) {
            failed = true;
            break;
          }
          chunk.copy(line, used, offset, chunk.length);
          used += size;
          break;
        }

        const size = newline - offset;
        if (used + size > MAX_LINE_BYTES) {
          failed = true;
          break;
        }
        chunk.copy(line, used, offset, newline);
        used += size;

        const record = parseRecord(line.subarray(0, used), decoder, expectedScope);
        used = 0;
        if (record === null) {
          failed = true;
          break;
        }
        if (
          record.observedAt !== null &&
          lastObservedAt !== null &&
          record.observedAt < lastObservedAt
        ) {
          failed = true;
          break;
        }
        if (publisher.publish(record.entries) !== true) {
          failed = true;
          break;
        }
        if (record.observedAt !== null) lastObservedAt = record.observedAt;
        offset = newline + 1;
      }
      if (failed) break;
    }

    // Every record must be LF-terminated; leftover bytes are a partial record.
    if (!failed && used !== 0) failed = true;
    ok = !failed;
  } catch {
    ok = false;
  } finally {
    if (!clearSnapshot(publisher)) ok = false;
  }
  return ok;
}
