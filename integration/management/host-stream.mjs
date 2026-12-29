import { validateReport } from './registry/validation.mjs';

const maxLineBytes = 4096;
const maxSampleAgeMs = 45_000;
const waitMs = 5_000;
const snapshotFields = ['schemaVersion', 'id', 'generation', 'os', 'version', 'features'];
const sampleFields = ['sampledAt', 'snapshot'];
const detailedSampleFields = [...sampleFields, 'checks'];
const decoder = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true });

function hasFields(value, fields) {
  return value !== null && typeof value === 'object' && !Array.isArray(value) &&
    Object.keys(value).length === fields.length && fields.every((field) => Object.hasOwn(value, field));
}

function parseSample(bytes, { id, generation, os, version }, hostChecks) {
  const sample = JSON.parse(decoder.decode(bytes));
  if (!hasFields(sample, hostChecks ? detailedSampleFields : sampleFields) ||
      !Number.isSafeInteger(sample.sampledAt) || sample.sampledAt <= 0) return;
  const { snapshot, sampledAt } = sample;
  if (!hasFields(snapshot, snapshotFields) ||
      os !== 'macos' || snapshot.os !== os || snapshot.schemaVersion !== 1 ||
      snapshot.id !== id || snapshot.generation !== generation || snapshot.version !== version) return;
  const { features } = snapshot;
  if (!hasFields(features, ['profile', 'modules']) || features.profile !== 'full' ||
      !hasFields(features.modules, ['core.host']) ||
      !['available', 'permission-required'].includes(features.modules['core.host'])) return;
  let checks;
  if (hostChecks) {
    if (!hasFields(sample.checks, ['screen', 'input'])) return;
    const { screen, input } = sample.checks;
    if (typeof screen !== 'boolean' || typeof input !== 'boolean' ||
        (screen && input) !== (features.modules['core.host'] === 'available')) return;
    checks = Object.freeze({
      screen: screen ? 'granted' : 'unknown',
      input: input ? 'granted' : 'unknown',
    });
  }
  validateReport({ id, generation, os, version, features, sequence: 1 });
  Object.freeze(features.modules);
  return { sampledAt, features: Object.freeze(features), checks };
}

export function createHostStream(input, binding, signal, hostChecks = false) {
  const controller = new AbortController();
  const line = Buffer.alloc(maxLineBytes);
  let length = 0;
  let discarding = false;
  let ended = false;
  let errorSeen = false;
  let errorCleanup;
  let latest;
  let taken;
  let wake;
  let timer;
  let waiting = false;
  let newestSampledAt = 0;
  let lastWall = Date.now();
  let lastMonotonic = performance.now();

  function readClock() {
    const wall = Date.now();
    const monotonic = performance.now();
    if (wall < lastWall || monotonic < lastMonotonic) {
      latest = taken = undefined;
      return;
    }
    lastWall = wall;
    lastMonotonic = monotonic;
    return { wall, monotonic };
  }

  function clearWait() {
    clearTimeout(timer);
    timer = undefined;
    const resolve = wake;
    wake = undefined;
    resolve?.();
  }

  function onError() {
    errorSeen = true;
    clearImmediate(errorCleanup);
    close();
  }

  function isEnded() {
    if (!ended && (signal?.aborted || input.readableEnded || input.destroyed || input.closed || input.errored)) {
      close();
    }
    return ended;
  }

  function close() {
    if (ended) return;
    ended = true;
    latest = taken = undefined;
    controller.abort();
    input.off('data', onData);
    input.off('end', close);
    input.off('close', close);
    // destroy(error) sets the flags before Node emits the error on nextTick.
    if (input.destroyed && input.errored && !errorSeen) {
      errorCleanup = setImmediate(() => input.off('error', onError));
    } else {
      input.off('error', onError);
    }
    signal?.removeEventListener('abort', close);
    input.pause();
    clearWait();
  }

  function acceptLine(bytes) {
    const clock = readClock();
    latest = null;
    taken = undefined;
    try {
      const sample = clock && parseSample(bytes, binding, hostChecks === true);
      if (sample && sample.sampledAt > newestSampledAt) {
        const age = clock.wall - sample.sampledAt;
        if (age >= 0 && age < maxSampleAgeMs) {
          newestSampledAt = sample.sampledAt;
          latest = { ...sample, expiresAt: clock.monotonic + maxSampleAgeMs - age };
        }
      }
    } catch {
      // Input and parser diagnostics can contain private source data.
    }
    clearWait();
  }

  function onData(chunk) {
    if (typeof chunk !== 'string' && !(chunk instanceof Uint8Array)) {
      close();
      return;
    }
    const bytes = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    let offset = 0;
    while (offset < bytes.length) {
      const newline = bytes.indexOf(0x0a, offset);
      const end = newline === -1 ? bytes.length : newline;
      if (!discarding) {
        if (length + end - offset > maxLineBytes) {
          discarding = true;
          latest = null;
          taken = undefined;
          clearWait();
        } else {
          bytes.copy(line, length, offset, end);
          length += end - offset;
        }
      }
      if (newline === -1) break;
      if (!discarding) acceptLine(line.subarray(0, length));
      discarding = false;
      length = 0;
      offset = newline + 1;
    }
  }

  function fresh(sample) {
    const clock = readClock();
    return clock && clock.wall >= sample.sampledAt &&
      clock.wall - sample.sampledAt < maxSampleAgeMs && clock.monotonic < sample.expiresAt;
  }

  function current(features) {
    if (isEnded() || !taken || taken.features !== features) return false;
    if (fresh(taken)) return true;
    taken = undefined;
    return false;
  }

  input.on('end', close);
  input.on('close', close);
  input.once('error', onError);
  signal?.addEventListener('abort', close, { once: true });
  if (!isEnded()) input.on('data', onData);

  return {
    signal: controller.signal,
    async take() {
      if (isEnded() || waiting) throw new Error('Host sample unavailable');
      if (latest === undefined) {
        waiting = true;
        try {
          await new Promise((resolve) => {
            wake = resolve;
            timer = setTimeout(clearWait, waitMs);
          });
        } finally {
          waiting = false;
        }
      }
      const sample = latest;
      latest = undefined;
      if (isEnded() || !sample || !fresh(sample)) throw new Error('Host sample unavailable');
      taken = sample;
      return sample.features;
    },
    current,
    checks(features) {
      if (hostChecks === true && current(features)) return taken.checks;
      return undefined;
    },
    get ended() {
      return isEnded();
    },
    close,
  };
}
