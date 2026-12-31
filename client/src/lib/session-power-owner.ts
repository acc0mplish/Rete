import type { SessionLifecycle, SessionPowerBinding } from "./session-power-binding.ts";

/** Keep this with the trusted connection owner. Replace with a fresh binding
 * on scope changes and end on disconnect, including with no mounted view. */
export function createSessionPowerOwner() {
  let current: SessionPowerBinding | null = null;
  let ended = false;
  let watched: SessionLifecycle | undefined;
  let unsubscribe: (() => void) | undefined;

  function detach() {
    watched = undefined;
    const stop = unsubscribe;
    unsubscribe = undefined;
    stop?.();
  }

  function end() {
    ended = true;
    detach();
    return replace(null);
  }

  // This subscription belongs to the connection, independent of view visibility.
  function watch(session: SessionLifecycle) {
    if (ended || (current && !current.controllerFor(session))) return;
    function observe() {
      if (watched !== session) return;
      if (session.state === "closed") void end();
      else if (current && (
        session.state !== "live"
        || session.qualityConnection !== current.qualityConnection
        || session.transportEpoch !== current.transportEpoch
        || session.viewOnly || session.viewOnlyPending || session.viewOnlyLocked
      )) void replace(null);
    }
    if (watched !== session) {
      detach();
      watched = session;
      const stop = session.subscribe(observe);
      if (watched === session) unsubscribe = stop;
      else stop();
    }
    observe();
  }

  const retired = new WeakSet<SessionPowerBinding>();
  const draining = new Set<SessionPowerBinding>();
  const listeners = new Set<() => void>();

  async function drain(binding: SessionPowerBinding, retry = false) {
    if (retry) await binding.retryRelease();
    const released = await binding.end();
    if (released) draining.delete(binding);
  }

  async function replace(next: SessionPowerBinding | null) {
    if (next && (ended || retired.has(next))) throw new Error("Expected a fresh session power binding");
    if (next !== current) {
      if (watched && next && !next.controllerFor(watched)) detach();
      const previous = current;
      current = next;
      if (previous) {
        retired.add(previous);
        draining.add(previous);
      }
      // Begin cleanup before observers see the new binding.
      const cleanup = [...draining].map(binding => drain(binding));
      if (next?.lifecycle) watch(next.lifecycle);
      if (current === next) for (const listener of [...listeners]) listener();
      await Promise.all(cleanup);
    } else {
      await Promise.all([...draining].map(binding => drain(binding)));
    }
    return draining.size === 0;
  }

  return {
    getSnapshot: () => current,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    replace,
    watch,
    end,
    async retryRelease() {
      await Promise.all([...draining].map(binding => drain(binding, true)));
      return draining.size === 0;
    },
  };
}

export type SessionPowerOwner = ReturnType<typeof createSessionPowerOwner>;
