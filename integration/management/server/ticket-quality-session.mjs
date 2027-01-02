// Trusted local composition for live desktop ticket quality (#166).
//
// Connects one real desktop session and the real support ticket store to the
// streaming quality runtime. Authority is re-derived from the store on every
// read; the store has no change feed, so polling detects assignment, version,
// consent, scope, session liveness, and connection identity changes and
// notifies the runtime.
//
// Trusted assumptions and limits:
// - There is a single writer per snapshot: the runtime serializes child
//   transitions and each child is torn down before its successor attaches.
// - A stored ticket authorizes this session only when the trusted store proves
//   the exact bound host session through store.confirmedSession(actor, id,
//   version). Missing proof, a thrown lookup, or a session id mismatch fails
//   closed; the optional public ticket.sessionId field is not trusted.
// - The runtime exposes no failure signal for a child that exits unexpectedly
//   for an unchanged identity, so such a child is not restarted until the
//   ticket scope, session, or connection identity changes. The store and session
//   are re-read on every poll/read rather than caching authority true.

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
  let pinnedTicketId = null;
  if (options.ticketId !== undefined) {
    if (
      typeof options.ticketId !== 'string' ||
      options.ticketId.length === 0 ||
      options.ticketId.length > 1024
    ) {
      throw new TypeError('ticketId must be a non-empty string of at most 1024 characters');
    }
    pinnedTicketId = options.ticketId;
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

  function confirmedSessionFor(ticketId, version) {
    try {
      if (typeof store.confirmedSession !== 'function') return null;
      const confirmed = store.confirmedSession(actorCopy, ticketId, version);
      if (typeof confirmed !== 'string' || confirmed.length === 0) return null;
      if (confirmed !== sessionId) return null;
      return confirmed;
    } catch {
      return null;
    }
  }

  function structurallyQualifies(item) {
    if (!isObject(item)) return false;
    if (item.state !== 'active') return false;
    if (item.ownerId !== actorCopy.id) return false;
    if (!isObject(item.permissions) || item.permissions.allowViewScreen !== true) return false;
    if (item.site !== undefined && item.site !== actorCopy.site) return false;
    if (!validIdentifier(item.id) || !validVersion(item.version)) return false;
    return true;
  }

  function ticketFromItem(item) {
    if (!structurallyQualifies(item)) return null;
    const confirmed = confirmedSessionFor(item.id, item.version);
    if (confirmed === null) return null;
    return Object.freeze({
      ticketId: item.id,
      version: item.version,
      ownerId: actorCopy.id,
      site: actorCopy.site,
      sessionId: confirmed,
    });
  }

  // The active ticket is derived from the store on every call. When a ticketId
  // is pinned, only that exact ticket is evaluated; unrelated tickets (even
  // malformed ones) are ignored, and duplicate entries for the same id fail
  // closed. Without a pinned id, exactly one qualifying active ticket owned by
  // the captured actor, with a valid version, screen consent, matching site
  // (when present), and a store-confirmed session binding matching this session
  // authorizes the session; errors, missing or mismatched confirmation proof,
  // malformed matches, and duplicate matches fail closed.
  function resolveTicket() {
    try {
      const result = store.advisor(actorCopy, { action: 'list' });
      const items = result && Array.isArray(result.items) ? result.items : null;
      if (items === null) return null;

      if (pinnedTicketId !== null) {
        let match = null;
        for (const item of items) {
          if (!isObject(item) || item.id !== pinnedTicketId) continue;
          if (match !== null) return null; // Duplicate entries for the pinned id.
          match = item;
        }
        if (match === null) return null;
        return ticketFromItem(match);
      }

      let found = null;
      for (const item of items) {
        if (!isObject(item)) continue;
        if (item.state !== 'active') continue;
        if (item.ownerId !== actorCopy.id) continue;
        if (!isObject(item.permissions) || item.permissions.allowViewScreen !== true) continue;
        if (item.site !== undefined && item.site !== actorCopy.site) continue;
        if (!validIdentifier(item.id) || !validVersion(item.version)) return null;
        const confirmed = confirmedSessionFor(item.id, item.version);
        if (confirmed === null) continue;
        if (found !== null) return null;
        found = Object.freeze({
          ticketId: item.id,
          version: item.version,
          ownerId: actorCopy.id,
          site: actorCopy.site,
          sessionId: confirmed,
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

  // Lightweight session key: live eligibility plus the pinned connection
  // identity. It never touches the ticket store, so session events for
  // unrelated fields (stats, quality evidence, etc.) stay store-free.
  function readSessionKey() {
    if (disposed) return 'invalid';
    try {
      if (!sessionLive()) return 'invalid';
      return JSON.stringify([
        session.id,
        session.state,
        session.mode,
        session.sid,
        session.transportEpoch,
        session.qualityConnection,
        session.closed === true,
      ]);
    } catch {
      return null;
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
      sessionId: ticket.sessionId,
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

  // Combined poll key: session eligibility/connection identity plus resolved
  // ticket identity. Returns the session key separately so session events can
  // detect changes without reading the store. When the session is not live the
  // store is not read, since authority is false regardless of ticket state.
  function observeKey() {
    const sessionKey = readSessionKey();
    if (sessionKey === null) return { sessionKey: null, key: null };
    if (sessionKey === 'invalid') return { sessionKey, key: JSON.stringify(['invalid']) };
    const ticketKey = readTicketKey();
    return {
      sessionKey,
      key: JSON.stringify(['live', sessionKey, ticketKey]),
    };
  }

  // Compare combined keys across polls and notify only on a change between
  // invalid and valid session/ticket state, a different ticket scope, or a
  // different session connection identity. Timer callbacks must never throw.
  let initial = observeKey();
  let lastSessionKey = initial.sessionKey;
  let lastKey = initial.key;
  initial = null;

  function poll() {
    timer = null;
    if (disposed) return;
    try {
      const next = observeKey();
      lastSessionKey = next.sessionKey;
      if (next.key !== lastKey) {
        lastKey = next.key;
        notify();
      }
    } catch {
      // Polling failures stay contained; the next poll re-reads the store.
    } finally {
      if (!disposed) schedulePoll();
    }
  }

  // Session events notify only when eligibility or connection identity moved,
  // so missed session notifications are still caught by polling and unrelated
  // session field ticks do not re-read the ticket store.
  function onSessionChange() {
    if (disposed) return;
    try {
      // Compare the cheap session identity first; avoid reading the ticket
      // store for unrelated session emissions that cannot change authority.
      const sessionKey = readSessionKey();
      if (sessionKey === lastSessionKey) return;
      const next = observeKey();
      lastSessionKey = next.sessionKey;
      if (next.key !== lastKey) {
        lastKey = next.key;
        notify();
      }
    } catch {
      // Session listener failures must not propagate into the session emitter.
    }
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
    try {
      const next = observeKey();
      lastSessionKey = next.sessionKey;
      lastKey = next.key;
    } catch {
      lastKey = null;
    }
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
