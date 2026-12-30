/** Synthetic, opt-in bridge between hidden-tab handling and support-session stopping.
 * All endpoint, grant, and power-hold effects go through caller-supplied local callbacks.
 */
import {
  prepareHiddenSession, type SessionVisibilitySnapshot, type VisibilityAccessContext, type VisibilitySession,
} from "./session-visibility.ts";
import {
  createSupportSessionState, supportIdentity, type SupportStateSnapshot,
  supportStopIsCurrent, type SupportStop, type SupportStopToken,
} from "./session-support-state.ts";

export interface SupportStopCall { readonly stop: SupportStop; readonly target: VisibilitySession }
export interface SupportGrantCall extends SupportStopCall { readonly grantId: string }
export interface SupportHoldCall extends SupportStopCall { readonly powerHoldId: string }
export interface SyntheticSupportCallbacks {
  readonly clientStop: (call: SupportStopCall) => Promise<unknown>;
  readonly hostStop: (call: SupportStopCall) => Promise<unknown>;
  readonly releaseGrant: (call: SupportGrantCall) => Promise<unknown>;
  readonly releasePowerHold: (call: SupportHoldCall) => Promise<unknown>;
}
export interface SyntheticSupportBridgeOptions {
  readonly enabled: boolean;
  readonly callbacks: SyntheticSupportCallbacks;
  readonly access?: VisibilityAccessContext | null;
  readonly consoleHidden?: boolean;
  readonly createStopId?: () => string;
  readonly requireCurrentEndpoints?: boolean;
}
export interface SyntheticSupportSnapshot extends SupportStateSnapshot {
  readonly enabled: boolean;
  readonly hidden: boolean;
}
export type SyntheticSupportBridge = ReturnType<typeof createSyntheticSupportBridge>;

function receiptOf(value: unknown): string | null {
  if (typeof value === "string") return value;
  if (value && typeof value === "object") {
    const receipt = (value as { readonly receipt?: unknown }).receipt;
    if (typeof receipt === "string") return receipt;
  }
  return null;
}

export function createSyntheticSupportBridge(
  target: VisibilitySession, options: SyntheticSupportBridgeOptions,
) {
  const enabled = options.enabled === true;
  const state = createSupportSessionState({ createStopId: options.createStopId });
  const inflight = new Set<string>();
  const listeners = new Set<() => void>();
  let hidden = false;
  let cached: SyntheticSupportSnapshot | undefined;
  let cachedState: SupportStateSnapshot | undefined;
  const notify = () => {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* observers cannot interrupt the bridge */ }
    }
  };
  state.subscribe(notify);

  function snapshot(): SyntheticSupportSnapshot {
    const current = state.getSnapshot();
    if (!cached || cachedState !== current || cached.hidden !== hidden) {
      cachedState = current;
      cached = Object.freeze({ ...current, enabled, hidden });
    }
    return cached;
  }
  function sync() {
    if (enabled) state.bind(target, supportIdentity(target));
    return snapshot();
  }
  function sameToken(stop: SupportStop, token: SupportStopToken) {
    return stop.id === token.id && stop.bindingEpoch === token.bindingEpoch &&
      stop.identity.id === token.identity.id && stop.identity.server === token.identity.server &&
      stop.identity.code === token.identity.code && stop.identity.hostKey === token.identity.hostKey &&
      stop.identity.sid === token.identity.sid && stop.identity.transportEpoch === token.identity.transportEpoch;
  }
  function invoke(call: SupportStopCall, evidence: string): Promise<unknown> {
    const { callbacks } = options;
    if (evidence === "client") return callbacks.clientStop(call);
    if (evidence === "host") return callbacks.hostStop(call);
    if (evidence.startsWith("grant:")) {
      return callbacks.releaseGrant({ ...call, grantId: evidence.slice("grant:".length) });
    }
    return callbacks.releasePowerHold({ ...call, powerHoldId: evidence.slice("powerHold:".length) });
  }
  function deliver(token: SupportStopToken, evidence: string, receipt: string | null) {
    if (!enabled) return;
    sync();
    const current = state.getSnapshot();
    if (!current.stop || !sameToken(current.stop, token) || !dispatchable(evidence, current)) return;
    const text = receipt ?? "";
    if (evidence === "client") state.receiveClientStop(token, text);
    else if (evidence === "host") state.receiveHostStop(token, text);
    else if (evidence.startsWith("grant:")) {
      state.receiveGrantRelease(token, evidence.slice("grant:".length), text);
    } else state.receivePowerHoldRelease(token, evidence.slice("powerHold:".length), text);
  }
  function dispatchable(evidence: string, current: SupportStateSnapshot) {
    return evidence.startsWith("grant:") || evidence.startsWith("powerHold:") ||
      (options.requireCurrentEndpoints ? supportStopIsCurrent(current) : state.canStopEndpoints());
  }
  function dispatch(token: SupportStopToken, evidence: string) {
    const key = token.id + "\u0000" + evidence;
    if (inflight.has(key)) return;
    const current = sync();
    const stop = current.stop;
    if (!stop || stop.state !== "pending" || !sameToken(stop, token) || !dispatchable(evidence, current)) return;
    if (!stop.pending.includes(evidence)) return;
    inflight.add(key);
    const { transportEpoch, ...identity } = stop.identity;
    const owner = Object.freeze(transportEpoch === null ? identity : { ...identity, transportEpoch });
    const call: SupportStopCall = Object.freeze({ stop, target: owner });
    let result: Promise<unknown>;
    try { result = Promise.resolve(invoke(call, evidence)); } catch (error) { result = Promise.reject(error); }
    void result.then(
      value => {
        inflight.delete(key);
        let receipt: string | null;
        try { receipt = receiptOf(value); } catch { return; }
        deliver(token, evidence, receipt);
      },
      () => { inflight.delete(key); /* receipt missing: stay ending, retry reissues only pending */ },
    );
  }

  return {
    getSnapshot: () => sync(),
    setHidden(value: boolean) { if (enabled) hidden = value; },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    /** Call the existing hidden-session preparation: input is released before hiding,
     * while host support presence stays present. Disabled bridges are inert. */
    hide(): SessionVisibilitySnapshot | null {
      if (!enabled) return null;
      sync();
      const visibility = prepareHiddenSession(target, options.access, options.consoleHidden);
      hidden = true;
      notify();
      return visibility;
    },
    canReenter() {
      if (!enabled) return true;
      return sync().reentryAllowed;
    },
    acquireGrant(grantId: string) {
      if (!enabled) return false;
      sync();
      return state.addGrant(grantId);
    },
    acquirePowerHold(powerHoldId: string) {
      if (!enabled) return false;
      sync();
      return state.addPowerHold(powerHoldId);
    },
    /** Atomically bind the stop to the current desktop identity epoch and disable
     * reentry before any callback runs. Duplicate calls keep the same pending stop. */
    requestStop(beforeDispatch?: () => void): SupportStop | null {
      if (!enabled) return null;
      sync();
      const previous = state.getSnapshot().stop;
      const stop = state.requestStop();
      if (!stop || (previous && previous.id === stop.id)) return stop;
      beforeDispatch?.();
      for (const evidence of stop.pending) dispatch(stop, evidence);
      return stop;
    },
    retryStop() {
      if (!enabled) return false;
      const current = sync();
      const stop = current.stop;
      if (!stop || stop.state !== "pending" || !stop.pending.some(evidence => dispatchable(evidence, current))) return false;
      for (const evidence of stop.pending) dispatch(stop, evidence);
      return true;
    },
  };
}
