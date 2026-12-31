import { useCallback, useMemo, useSyncExternalStore } from "react";
import {
  createSyntheticCaptureCapability, onCaptureInvalidated, syntheticCaptureGrant,
} from "./capture-access.ts";
import type { MinimapApproval } from "./minimap-approval.ts";
import type { RemoteSession } from "./session.ts";
import type { store as sessionStore } from "./store.ts";

export type SessionMinimapApproval = Readonly<{
  session: RemoteSession;
  screen: HTMLDivElement;
  canvas: HTMLCanvasElement;
  epoch: number;
  approval: MinimapApproval;
}>;

/** Trusted in-process opt-in. Publish immutable snapshots and signal changes synchronously. */
export type MinimapApprovalProvider = Readonly<{
  getSnapshot: () => SessionMinimapApproval | undefined;
  subscribe: (changed: () => void) => () => void;
}>;

type ActiveStore = Pick<typeof sessionStore, "get" | "subscribe">;
type ApprovalEpochs = {
  surfaceEpoch: unknown;
  transportEpoch: unknown;
  invalidated: boolean;
};
const approvalEpochs = new WeakMap<SessionMinimapApproval, ApprovalEpochs>();

function captureApprovalEpochs(snapshot: SessionMinimapApproval, session: RemoteSession): ApprovalEpochs {
  const existing = approvalEpochs.get(snapshot);
  if (existing) return existing;
  const captured: ApprovalEpochs = {
    surfaceEpoch: session.surfaceEpoch,
    transportEpoch: session.transportEpoch,
    invalidated: false,
  };
  approvalEpochs.set(snapshot, captured);
  return captured;
}
const screenKeys = new WeakMap<HTMLDivElement, number>();
let nextScreenKey = 0;
export function minimapScreenKey(screen: HTMLDivElement): number {
  const existing = screenKeys.get(screen);
  if (existing !== undefined) return existing;
  const key = nextScreenKey++;
  screenKeys.set(screen, key);
  return key;
}

const noApproval = () => undefined;

function active(session: RemoteSession, store: ActiveStore): boolean {
  const state = store.get();
  return !state.consoleHidden && state.view === session.id
    && state.sessions.find((candidate) => candidate.id === state.view) === session
    && !state.parkedTabs.includes(session) && session.state === "live"
    && !session.application && (!session.extension || session.extensionState === "on")
    && session.scaleMode === "native" && session.zoom > 1
    && !session.annotating && !session.pointerLocked && !session.privacyWanted;
}

export function bindMinimapApproval(
  session: RemoteSession,
  store: ActiveStore,
  provider: MinimapApprovalProvider,
  snapshot: SessionMinimapApproval,
): MinimapApproval | undefined {
  const { screen, canvas, epoch, approval } = snapshot;
  const { capability, sessionId, surfaceId } = approval;
  const grant = syntheticCaptureGrant(capability);
  if (!grant || snapshot.session !== session || sessionId !== session.id
      || grant.scope.sessionId !== sessionId || grant.scope.surfaceId !== surfaceId
      || grant.canvas !== canvas) return undefined;
  const captured = captureApprovalEpochs(snapshot, session);
  if (captured.invalidated) return undefined;

  const epochsUnchanged = () => {
    if (captured.invalidated) return false;
    if (Object.is(session.surfaceEpoch, captured.surfaceEpoch)
        && Object.is(session.transportEpoch, captured.transportEpoch)) return true;
    captured.invalidated = true;
    return false;
  };

  const current = () => {
    try {
      if (!epochsUnchanged()) return false;
      return provider.getSnapshot() === snapshot && active(session, store)
        && Number.isSafeInteger(epoch) && session.qualityConnection === epoch && session.screen === screen
        && screen.contains(canvas) && syntheticCaptureGrant(capability) === grant;
    } catch {
      return false;
    }
  };
  if (!current()) return undefined;

  return {
    sessionId,
    surfaceId,
    capability: createSyntheticCaptureCapability({
      scope: grant.scope,
      canvas,
      current: () => current() ? grant.current() : undefined,
      subscribe(revoke) {
        let revoked = false;
        const revokeOnce = () => {
          if (revoked) return;
          revoked = true;
          revoke();
        };
        const check = () => { if (!current()) revokeOnce(); };
        const releases: (() => void)[] = [];
        const release = () => {
          for (const off of releases.splice(0).reverse()) {
            try { off(); } catch { /* Continue releasing independent subscriptions. */ }
          }
        };
        try {
          releases.push(provider.subscribe(check));
          releases.push(session.subscribe(check));
          releases.push(store.subscribe(check));
          releases.push(onCaptureInvalidated(capability, revokeOnce));
          releases.push(grant.subscribe(revokeOnce));
          if (releases.some((off) => typeof off !== "function")) throw new Error("Missing approval cleanup");
          check();
          return release;
        } catch (error) {
          release();
          throw error;
        }
      },
    }),
  };
}

export function useMinimapApproval(session: RemoteSession, provider: MinimapApprovalProvider | undefined, store: ActiveStore) {
  const getSnapshot = useCallback(() => {
    try { return provider?.getSnapshot(); } catch { return undefined; }
  }, [provider]);
  const subscribe = useCallback((changed: () => void) => {
    try { return provider?.subscribe(changed) ?? (() => {}); } catch { return () => {}; }
  }, [provider]);
  const snapshot = useSyncExternalStore(subscribe, getSnapshot, noApproval);
  const enabled = provider && snapshot && active(session, store);
  const epoch = session.qualityConnection;
  return useMemo(() => enabled && provider && snapshot && epoch !== null
    ? bindMinimapApproval(session, store, provider, snapshot) : undefined,
  [enabled, epoch, session, session.screen, store, provider, snapshot]);
}
