import { createSyntheticSupportBridge, type SyntheticSupportBridgeOptions } from "./session-support-bridge";
import { supportStopIsCurrent } from "./session-support-state";
import type { VisibilitySession } from "./session-visibility";

export type SessionSupportOptions = Pick<SyntheticSupportBridgeOptions, "enabled" | "callbacks">;

export function bindSessionSupport(target: VisibilitySession, options: SessionSupportOptions, hooks: {
  readonly current: () => boolean;
  readonly hide: () => void;
  readonly publish: () => void;
  readonly remove: () => void;
}) {
  if (options.enabled !== true) return;
  const bridge = createSyntheticSupportBridge(target, { ...options, requireCurrentEndpoints: true });
  if (bridge.getSnapshot().binding?.identity.transportEpoch == null) return;
  let queued = false;
  let closed = false;
  let foreground = true;
  const unsubscribe = bridge.subscribe(() => {
    if (queued || closed) return;
    queued = true;
    queueMicrotask(() => {
      const snapshot = bridge.getSnapshot();
      queued = false;
      if (closed || !hooks.current()) return;
      if (snapshot.phase === "ended" && supportStopIsCurrent(snapshot)) {
        closed = true;
        unsubscribe();
        hooks.remove();
      } else hooks.publish();
    });
  });
  return {
    getSnapshot: bridge.getSnapshot,
    canEnter: () => {
      const snapshot = bridge.getSnapshot();
      return snapshot.reentryAllowed && snapshot.binding?.identity.transportEpoch != null;
    },
    acquireGrant: (id: string) => bridge.getSnapshot().binding?.identity.transportEpoch != null && bridge.acquireGrant(id),
    acquirePowerHold: (id: string) => bridge.getSnapshot().binding?.identity.transportEpoch != null && bridge.acquirePowerHold(id),
    present(next: boolean) {
      const lostForeground = foreground && !next;
      foreground = next;
      bridge.setHidden(!next);
      if (lostForeground) {
        if (target.setTabHidden) target.setTabHidden(true);
        else target.setInteractive?.(false);
      }
    },
    stop() {
      const snapshot = bridge.getSnapshot();
      if (snapshot.stop) bridge.retryStop();
      else if (snapshot.binding?.identity.transportEpoch != null || snapshot.phase === "ending") {
        return bridge.requestStop(hooks.hide);
      }
      return snapshot.stop;
    },
  };
}
