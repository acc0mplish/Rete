// Trusted local composition for live desktop ticket quality (#166).
//
// Connects one real desktop session and the real support ticket store to the
// streaming quality runtime. Authority is re-derived from the store on every
// read; the store has no change feed, so polling detects assignment, version,
// consent, and scope changes and notifies the runtime.

import { watchTicketQuality } from './ticket-quality-runtime.mjs';

const DEFAULT_POLL_MS = 250;

function isObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

function validIdentifier(value) {
  return typeof value === 'string' && value.length > 0;
}

function validVersion(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

function validPollMs(value) {
  return typeof value === 'number' && Number.isSafeInteger(value) && value > 0;
}

function inertHandle() {
  const done = Promise.resolve();
  return {
    dispose: () => done,
    settled: () => done,
    refresh() {},
  };
}

export function createTicketQualitySession(options = {}) {
  if (!isObject(options)) {
    throw new TypeError('createTicketQualitySession requires an options object');
  }
  const { store, actor, session, dbPath } = options;
  if (!store || typeof store.advisor !== 'function') {
    throw new TypeError('store.advisor is required');
  }
  if (!isObject(actor) || !validIdentifier(actor.id) || !validIdentifier(actor.site)) {
    throw new TypeError('actor.id and actor.site are required');
  }
  if (
    !isObject(session) ||
    !validIdentifier(session.id) ||
    typeof session.subscribe !== 'function' ||
    typeof session.subscribePresentation !== 'function'
  ) {
    throw new TypeError('session with id, subscribe and subscribePresentation is required');
  }
  if (typeof dbPath !== 'string' || dbPath.length === 0) {
    throw new TypeError('dbPath is required');
  }

  // Capture immutable actor identity and the session binding at creation.
  const actorCopy = Object.freeze({ id: actor.id, site: actor.site });
  const sessionId = session.id;
  const pollMs = validPollMs(options.pollMs) ? options.pollMs : DEFAULT_POLL_MS;

  let disposed = false;
  let disposePromise = null;
  let timer = null;
  let sessionOff = null;
  let runtime = null;
  // Source and authority keep independent subscriptions: the runtime
  // subscribes to both with the same callback and may release one while the
  // other stays attached, so a shared Set would drop the surviving listener.
  const sourceListeners = new Set();
  const authorityListeners = new Set();

  function notify() {
    for (const listener of new Set([...sourceListeners, ...authorityListeners])) {
      try {
        listener();
      } catch {
        // Listener failures must not break polling or other subscribers.
      }
    }
  }

  function listenerSet(kind) {
    return (listener) => {
      if (disposed || typeof listener !== 'function') return () => {};
      kind.add(listener);
      let active = true;
      return () => {
        if (!active) return;
        active = false;
        kind.delete(listener);
      };
    };
  }

  // The active ticket is derived from the store on every call. Exactly one
  // active ticket owned by the captured actor, with a valid version, screen
  // consent, matching site (when present), and matching session binding (when
  // present) authorizes the session. Errors, malformed matches, and duplicate
  // matches fail closed.
  function resolveTicket() {
    try {
      const result = store.advisor(actorCopy, { action: 'list' });
      const items = result && Array.isArray(result.items) ? result.items : null;
      if (items === null) return null;

      let found = null;
      for (const item of items) {
        if (!isObject(item)) continue;
        if (item.state !== 'active') continue;
        if (item.ownerId !== actorCopy.id) continue;
        if (!isObject(item.permissions) || item.permissions.allowViewScreen !== true) continue;
        if (item.site !== undefined && item.site !== actorCopy.site) continue;
        if (item.sessionId !== undefined && item.sessionId !== sessionId) continue;
        if (!validIdentifier(item.id) || !validVersion(item.version)) return null;
        if (found !== null) return null;
        found = Object.freeze({
          ticketId: item.id,
          version: item.version,
          ownerId: actorCopy.id,
          site: actorCopy.site,
        });
      }
      return found;
    } catch {
      return null;
    }
  }

  function readTicketKey() {
    try {
      const ticket = resolveTicket();
      if (ticket === null) return null;
      return JSON.stringify([ticket.ticketId, ticket.version, ticket.ownerId, ticket.site]);
    } catch {
      return null;
    }
  }

  function sessionLive() {
    try {
      if (session.id !== sessionId) return false;
      if (session.state !== 'live' || session.mode !== 'desktop') return false;
      const kind = session.kind;
      if (kind !== undefined && kind !== null && kind !== 'desktop') return false;
      if (session.closed === true) return false;
      if (session.sid == null || session.transportEpoch == null || session.qualityConnection == null) {
        return false;
      }
      return true;
    } catch {
      return false;
    }
  }

  function authoritySnapshot() {
    if (disposed || !sessionLive()) return false;
    return resolveTicket() !== null;
  }

  const authority = Object.freeze({
    getSnapshot: authoritySnapshot,
    subscribe: listenerSet(authorityListeners),
  });

  function sourceSnapshot() {
    if (disposed || !sessionLive()) return null;
    const ticket = resolveTicket();
    if (ticket === null) return null;
    const scope = Object.freeze({
      ticketId: ticket.ticketId,
      version: ticket.version,
      ownerId: actorCopy.id,
      site: actorCopy.site,
      sessionId,
    });
    return { session, authority, scope };
  }

  const source = Object.freeze({
    getSnapshot: sourceSnapshot,
    subscribe: listenerSet(sourceListeners),
  });

  function stopTimer() {
    if (timer === null) return;
    clearTimeout(timer);
    timer = null;
  }

  function schedulePoll() {
    if (disposed) return;
    // Node clamps delays above 2^31-1 to 1 ms; avoid a busy loop for valid
    // large safe-integer poll intervals.
    const delay = Math.min(pollMs, 0x7fffffff);
    timer = setTimeout(poll, delay);
    if (typeof timer.unref === 'function') timer.unref();
  }

  // Compare resolved authority identity across polls and notify only on a
  // change between invalid and valid, or on a different ticket scope. Timer
  // callbacks must never throw.
  let lastKey = readTicketKey();

  function poll() {
    timer = null;
    if (disposed) return;
    try {
      const key = readTicketKey();
      if (key !== lastKey) {
        lastKey = key;
        notify();
      }
    } catch {
      // Polling failures stay contained; the next poll re-reads the store.
    } finally {
      if (!disposed) schedulePoll();
    }
  }

  function onSessionChange() {
    if (disposed) return;
    notify();
  }

  function cleanup() {
    stopTimer();
    const off = sessionOff;
    sessionOff = null;
    if (off !== null) {
      try { off(); } catch { /* Teardown is best effort. */ }
    }
    sourceListeners.clear();
    authorityListeners.clear();
  }

  // Subscribe to the live session before starting the runtime so early
  // identity changes are observed even if runtime construction fails.
  try {
    const off = session.subscribe(onSessionChange);
    if (typeof off !== 'function') throw new Error('Missing session unsubscribe');
    sessionOff = off;
  } catch {
    cleanup();
    return inertHandle();
  }

  try {
    if (typeof watchTicketQuality !== 'function') throw new Error('Runtime unavailable');
    runtime = watchTicketQuality({ source, dbPath });
  } catch {
    cleanup();
    return inertHandle();
  }
  if (
    !runtime ||
    typeof runtime !== 'object' ||
    typeof runtime.dispose !== 'function' ||
    typeof runtime.settled !== 'function'
  ) {
    if (runtime && typeof runtime.dispose === 'function') {
      try { runtime.dispose(); } catch { /* Invalid handle cleanup. */ }
    }
    runtime = null;
    cleanup();
    return inertHandle();
  }

  schedulePoll();

  function refresh() {
    if (disposed) return;
    lastKey = readTicketKey();
    notify();
  }

  function dispose() {
    if (disposePromise !== null) return disposePromise;
    disposed = true;
    cleanup();
    let runtimeDispose;
    try {
      runtimeDispose = runtime.dispose();
    } catch {
      runtimeDispose = undefined;
    }
    disposePromise = Promise.resolve(runtimeDispose);
    return disposePromise;
  }

  function settled() {
    if (disposePromise !== null) return disposePromise;
    try {
      return Promise.resolve(runtime.settled());
    } catch {
      return Promise.resolve();
    }
  }

  return { dispose, settled, refresh };
}
