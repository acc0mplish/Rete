import { createTicketQualityMonitor } from '../../../client/src/lib/ticket-quality-monitor.ts';

// Trusted local host composition for live ticket quality telemetry. Wraps the
// desktop authority so every authorization read also re-checks, against the
// management store, that the captured actor still sees exactly one matching
// active ticket in the captured scope.

const text = (value) => (typeof value === 'string' ? value : '');
const isObject = (value) => value !== null && typeof value === 'object' && !Array.isArray(value);
const isVersion = (value) => typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;

export function attachTicketMonitor({ store, actor, scope, session, authority, publisher } = {}) {
  if (!store || typeof store.advisor !== 'function') throw new TypeError('store.advisor is required');
  if (!authority || typeof authority.getSnapshot !== 'function' || typeof authority.subscribe !== 'function') {
    throw new TypeError('authority.getSnapshot and authority.subscribe are required');
  }
  if (!isObject(session) || !isObject(publisher) || !isObject(actor) || !isObject(scope)) {
    throw new TypeError('session, publisher, actor and scope are required');
  }
  // Capture immutable identity so later caller mutation cannot widen the scope.
  const actorCopy = Object.freeze({ id: text(actor.id), site: text(actor.site) });
  const scopeCopy = Object.freeze({
    ticketId: text(scope.ticketId), version: scope.version, ownerId: text(scope.ownerId),
    site: text(scope.site), sessionId: text(scope.sessionId),
  });
  const sessionId = text(session.id);
  const scopeValid =
    actorCopy.id.length > 0 && actorCopy.site.length > 0 && actorCopy.site === scopeCopy.site &&
    scopeCopy.ticketId.length > 0 && isVersion(scopeCopy.version) &&
    scopeCopy.ownerId === actorCopy.id && scopeCopy.sessionId.length > 0 &&
    sessionId === scopeCopy.sessionId;

  // Re-read the store every time; fail closed on errors, malformed items,
  // missing matches, and ambiguous duplicate matches.
  function ticketActive() {
    if (!scopeValid) return false;
    let result;
    try { result = store.advisor(actorCopy, { action: 'list' }); } catch { return false; }
    const items = result && Array.isArray(result.items) ? result.items : null;
    if (!items) return false;
    let found = false;
    for (const item of items) {
      if (!isObject(item) || item.id !== scopeCopy.ticketId || item.state !== 'active') continue;
      if (item.version !== scopeCopy.version || item.ownerId !== actorCopy.id) continue;
      if (!isObject(item.permissions) || item.permissions.allowViewScreen !== true) continue;
      if (item.sessionId !== undefined && item.sessionId !== sessionId) continue;
      if (found) return false;
      found = true;
    }
    return found;
  }

  let disposed = false;
  let unsubscribeAuthority = null;
  const listeners = new Set();

  function read() {
    if (disposed || !ticketActive()) return false;
    try { return authority.getSnapshot() === true; } catch { return false; }
  }

  function subscribe(listener) {
    if (typeof listener !== 'function' || disposed) return () => {};
    listeners.add(listener);
    if (unsubscribeAuthority === null) {
      let off;
      try {
        off = authority.subscribe(() => {
          if (disposed) return;
          for (const current of Array.from(listeners)) {
            try { current(); } catch { /* isolate listener failures */ }
          }
        });
      } catch (error) {
        listeners.delete(listener);
        throw error;
      }
      if (typeof off !== 'function') {
        listeners.delete(listener);
        throw new TypeError('authority.subscribe must return an unsubscribe function');
      }
      unsubscribeAuthority = off;
      if (listeners.size === 0) {
        unsubscribeAuthority = null;
        try { off(); } catch { /* ignore authority unsubscribe failures */ }
      }
    }
    let active = true;
    return () => {
      if (!active) return;
      active = false;
      listeners.delete(listener);
      if (listeners.size === 0 && unsubscribeAuthority !== null) {
        const off = unsubscribeAuthority;
        unsubscribeAuthority = null;
        try { off(); } catch { /* ignore authority unsubscribe failures */ }
      }
    };
  }

  const wrappedAuthority = Object.freeze({ getSnapshot: read, subscribe });
  const monitor = createTicketQualityMonitor({ session, scope: scopeCopy, publisher, authority: wrappedAuthority });

  function dispose() {
    if (disposed) return;
    if (monitor && typeof monitor.dispose === 'function') {
      try { monitor.dispose(); } catch { /* still release authority subscription */ }
    }
    disposed = true;
    listeners.clear();
    const off = unsubscribeAuthority;
    unsubscribeAuthority = null;
    if (off) { try { off(); } catch { /* ignore authority unsubscribe failures */ } }
  }

  return { dispose };
}
