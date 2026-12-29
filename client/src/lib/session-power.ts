import {
  hostPowerReading, samePowerScope, type HostPowerReading, type SessionPowerAvailability,
  type SessionPowerContext, type SessionPowerScope,
} from "./session-power-policy.ts";

export interface SessionPowerLease {
  /** Release this grant only. Must be safe to retry after an ambiguous failure. */
  release(): Promise<void>;
}

export interface SessionPowerAdapter {
  authority?: {
    read(): SessionPowerContext | null;
    subscribe(onChange: () => void): () => void;
  };
  /** Issue a distinct session-bound lease. Rejection must leave no lease outstanding.
   * Check isCurrent after any synchronous callbacks just before dispatch.
   * The host must independently expire leases at session end, including on client loss.
   */
  acquire(scope: SessionPowerScope, isCurrent: () => boolean): Promise<SessionPowerLease>;
}

type Phase = "idle" | "requesting" | "held" | "releasing" | "acquireFailed" | "releaseFailed";

export type SessionPowerSnapshot = Readonly<{
  availability: SessionPowerAvailability;
  phase: Phase;
  hostPower?: HostPowerReading;
}>;

type Attempt = {
  cancelled: boolean;
  lease?: SessionPowerLease;
};

/** Own one user's lease lifecycle outside React. Feed authoritative context changes
 * through update, and retain the controller through end and any cleanup retries.
 */
export function createSessionPower(adapter?: SessionPowerAdapter) {
  let context: SessionPowerContext | null = null;
  let ended = false;
  let attempt: Attempt | undefined;
  let phase: Phase = "idle";
  const listeners = new Set<() => void>();

  function readSnapshot(): SessionPowerSnapshot {
    const availability = ended ? "disconnected" : !adapter ? "unsupported" : context?.access ?? "disconnected";
    return Object.freeze({
      availability,
      phase,
      hostPower: availability === "allowed" ? context?.hostPower : undefined,
    });
  }

  let snapshot = readSnapshot();
  function publish() {
    snapshot = readSnapshot();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A subscriber cannot interrupt the lease lifecycle.
      }
    }
  }

  async function release(lease: SessionPowerLease) {
    phase = "releasing";
    publish();
    try {
      await lease.release();
    } catch {
      phase = "releaseFailed";
      publish();
      return;
    }
    attempt = undefined;
    phase = "idle";
    publish();
  }

  async function cancel() {
    const current = attempt;
    if (!current || current.cancelled) return;
    current.cancelled = true;
    if (current.lease) return release(current.lease);
    // Keep acquisition serialized until the pending reply settles.
    phase = "releasing";
    publish();
  }

  function applyContext(next: SessionPowerContext | null) {
    const invalidated = !next || next.access !== "allowed"
      || (context !== null && !samePowerScope(context.scope, next.scope));
    context = next && {
      scope: Object.freeze({ ...next.scope }),
      access: next.access,
      hostPower: hostPowerReading(next.hostPower),
    };
    if (invalidated && !attempt) phase = "idle";
    if (invalidated && attempt && !attempt.cancelled) return cancel();
    publish();
  }

  const authority = adapter?.authority;
  let readRevision = 0;
  // A superseded read must be ignored. A current read failure disconnects.
  function readAuthority() {
    const revision = ++readRevision;
    let next: SessionPowerContext | null;
    try {
      next = authority?.read() ?? null;
    } catch {
      next = null;
    }
    return ended || revision !== readRevision ? undefined : next;
  }
  function refreshContext() {
    if (!authority || ended) return;
    const next = readAuthority();
    if (next !== undefined) void applyContext(next);
  }
  const unsubscribeAuthority = authority?.subscribe(refreshContext);
  refreshContext();

  return {
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    update(next: SessionPowerContext | null) {
      if (!ended && !authority) return applyContext(next);
    },
    end() {
      if (ended) return;
      ended = true;
      const cleanup = applyContext(null);
      try {
        unsubscribeAuthority?.();
      } catch {
        // A retained authority listener is inert once ended.
      }
      return cleanup;
    },
    async request() {
      if (!adapter || !context || ended || context.access !== "allowed" || attempt) return;
      const scope = context.scope;
      if (authority) {
        const next = readAuthority();
        if (next === undefined || attempt) return;
        if (next?.access !== "allowed" || !samePowerScope(scope, next.scope)) {
          void applyContext(next);
          return;
        }
      }
      const current: Attempt = { cancelled: false };
      attempt = current;
      phase = "requesting";
      publish();

      if (current.cancelled) {
        attempt = undefined;
        phase = "idle";
        publish();
        return;
      }

      let lease: SessionPowerLease;
      try {
        lease = await adapter.acquire(scope, () => !ended && attempt === current && !current.cancelled);
      } catch {
        refreshContext();
        attempt = undefined;
        phase = current.cancelled ? "idle" : "acquireFailed";
        publish();
        return;
      }
      refreshContext();
      current.lease = lease;
      if (current.cancelled) return release(lease);
      phase = "held";
      publish();
    },
    cancel,
    async retryRelease() {
      if (phase !== "releaseFailed" || !attempt?.lease) return;
      return release(attempt.lease);
    },
  };
}

export type SessionPowerController = ReturnType<typeof createSessionPower>;
