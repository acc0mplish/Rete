// Runtime owner for the streaming ticket-quality child (#166).
//
// Watches an immutable session/authority/scope snapshot source and keeps at
// most one child writer alive for the current authorized live session. State
// transitions are serialized: the previous child is fully disposed and its
// done promise settled before a successor is attached.

import { attachQualityChild } from './ticket-quality-child.mjs';

const objectIds = new WeakMap();
let nextObjectId = 1;

function validIdentifier(value) {
  return typeof value === 'string' && value.length > 0;
}

function captureScope(scope) {
  if (scope === null || typeof scope !== 'object') return null;
  const { ticketId, version, ownerId, site, sessionId } = scope;
  if (!validIdentifier(ticketId) || !validIdentifier(ownerId)
    || !validIdentifier(site) || !validIdentifier(sessionId)) return null;
  if (typeof version !== 'number' || !Number.isSafeInteger(version) || version < 0) return null;
  return { ticketId, version, ownerId, site, sessionId };
}

function objectId(value) {
  let id = objectIds.get(value);
  if (id === undefined) objectIds.set(value, id = nextObjectId++);
  return id;
}

function identityOf(session, authority, scope) {
  return JSON.stringify([objectId(session), objectId(authority), session.id, session.sid,
    session.transportEpoch, session.qualityConnection, scope.ticketId, scope.version,
    scope.ownerId, scope.site, scope.sessionId]);
}

function identityFrom({ key, session, authority }) {
  return { key, session, authority };
}

function sameIdentity(a, b) {
  return a !== null && b !== null && a.key === b.key
    && a.session === b.session && a.authority === b.authority;
}

export function watchTicketQuality({ source, dbPath } = {}) {
  let disposed = false;
  let disposePromise = null;
  const idleWaiters = [];

  let sourceOff = null;
  let authoritySub = null;
  let runningChild = null;
  let failed = null;

  let pending = false;
  let draining = false;
  let loopPromise = Promise.resolve();

  const notify = () => { schedule(); };

  function settleIdle() {
    if (!draining && !pending) for (const resolve of idleWaiters.splice(0)) resolve();
  }

  function unsubscribeAuthority() {
    const sub = authoritySub;
    authoritySub = null;
    if (sub === null) return;
    try { sub.off(); } catch { /* Unsubscribe failures are ignored. */ }
  }

  function updateAuthority(next) {
    if (authoritySub !== null && authoritySub.authority === next) return;
    unsubscribeAuthority();
    if (next === null) return;
    const off = next.subscribe(notify);
    if (typeof off !== 'function') throw new Error('Missing authority unsubscribe');
    authoritySub = { authority: next, off };
  }

  function readPlan() {
    const snapshot = source.getSnapshot();
    if (snapshot === null || typeof snapshot !== 'object') { updateAuthority(null); return null; }
    const { session, authority, scope: rawScope } = snapshot;
    const validAuthority = authority !== null && typeof authority === 'object'
      && typeof authority.getSnapshot === 'function'
      && typeof authority.subscribe === 'function';
    if (!validAuthority) { updateAuthority(null); return null; }
    updateAuthority(authority);

    let consent = false; try { consent = authority.getSnapshot() === true; } catch { consent = false; }
    if (!consent) return null;

    if (session === null || typeof session !== 'object') return null;
    const scope = captureScope(rawScope);
    if (scope === null) return null;
    if (session.state !== 'live' || session.mode !== 'desktop') return null;
    if (session.id !== scope.sessionId) return null;
    if (session.sid == null || session.transportEpoch == null
      || session.qualityConnection == null) return null;

    let key;
    try { key = identityOf(session, authority, scope); } catch { return null; }
    return { key, session, authority, scope };
  }

  async function stopCurrent() {
    const entry = runningChild;
    if (entry === null) return;
    runningChild = null;
    try { entry.child.dispose(); } catch { /* Teardown is best effort. */ }
    try { await entry.child.done; } catch { /* Done rejection still settles. */ }
  }

  function finishEntry(entry) {
    entry.ended = true;
    if (disposed || runningChild !== entry) return;
    runningChild = null;
    failed = identityFrom(entry);
    try { entry.child.dispose(); } catch { /* Already finished. */ }
    schedule();
  }

  async function reconcile() {
    if (disposed) return;
    let plan;
    try {
      plan = readPlan();
    } catch {
      // Snapshot or authority subscription errors: release the child and wait
      // for a fresh source/authority notification before trying again.
      await stopCurrent();
      return;
    }

    if (plan === null) { failed = null; await stopCurrent(); return; }
    if (!sameIdentity(failed, plan)) failed = null;

    const current = runningChild;
    if (current !== null) {
      if (!current.ended && sameIdentity(current, plan)) return;
      if (sameIdentity(current, plan)) failed = identityFrom(plan);
      await stopCurrent();
      if (!disposed) pending = true; // Re-read the latest identity before attaching.
      return;
    }

    // A child that ended on its own for this identity is not restarted until
    // the identity or authorization changes.
    if (sameIdentity(failed, plan)) return;

    const authority = {
      getSnapshot() {
        try {
          const snapshot = source.getSnapshot();
          if (snapshot === null || typeof snapshot !== 'object') return false;
          const { session, authority: currentAuthority } = snapshot;
          if (session !== plan.session || currentAuthority !== plan.authority) return false;
          const scope = captureScope(snapshot.scope);
          if (scope === null
            || scope.ticketId !== plan.scope.ticketId
            || scope.version !== plan.scope.version
            || scope.ownerId !== plan.scope.ownerId
            || scope.site !== plan.scope.site
            || scope.sessionId !== plan.scope.sessionId) return false;
          if (identityOf(session, currentAuthority, scope) !== plan.key) return false;
          return plan.authority.getSnapshot() === true;
        } catch {
          return false;
        }
      },
      subscribe(listener) { return plan.authority.subscribe(listener); },
    };

    let child;
    try {
      child = attachQualityChild({ session: plan.session, authority, scope: plan.scope, dbPath });
    } catch {
      failed = identityFrom(plan);
      return;
    }
    if (child === null || typeof child !== 'object'
      || typeof child.dispose !== 'function' || child.done == null) {
      failed = identityFrom(plan);
      try { child?.dispose?.(); } catch { /* Invalid handle cleanup. */ }
      return;
    }

    const entry = { ...identityFrom(plan), child, ended: false };
    runningChild = entry;
    Promise.resolve(child.done).then(
      () => { finishEntry(entry); },
      () => { finishEntry(entry); },
    );
  }

  async function drain() {
    try {
      while (pending && !disposed) {
        pending = false;
        await reconcile();
      }
    } catch { /* Keep the queue idle on a transition failure. */ } finally {
      draining = false;
      if (pending && !disposed) schedule();
      else { pending = false; if (!disposed) settleIdle(); }
    }
  }

  function schedule() {
    if (disposed) return;
    pending = true;
    if (draining) return;
    draining = true;
    loopPromise = drain();
  }

  function dispose() {
    if (disposePromise !== null) return disposePromise;
    disposed = true;
    pending = false;
    const off = sourceOff; sourceOff = null;
    if (off !== null) try { off(); } catch { /* Unsubscribe failures are ignored. */ }
    unsubscribeAuthority();
    const stopPromise = stopCurrent();
    disposePromise = (async () => {
      try {
        await Promise.allSettled([loopPromise, stopPromise]);
        await stopCurrent();
      } finally { settleIdle(); }
    })();
    return disposePromise;
  }

  function settled() {
    if (disposePromise !== null) return disposePromise;
    if (!draining && !pending) return Promise.resolve();
    return new Promise((resolve) => { idleWaiters.push(resolve); });
  }

  const api = { dispose, settled };

  if (source === null || typeof source !== 'object'
    || typeof source.getSnapshot !== 'function' || typeof source.subscribe !== 'function') {
    dispose();
    return api;
  }

  try {
    const off = source.subscribe(notify);
    if (typeof off !== 'function') throw new Error('Missing source unsubscribe');
    sourceOff = off;
  } catch {
    dispose();
    return api;
  }

  schedule();
  return api;
}
