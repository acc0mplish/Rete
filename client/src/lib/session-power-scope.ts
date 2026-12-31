import type { SessionPowerSnapshot } from "./session-power.ts";

/**
 * Remote host power belongs to a live session only. Direct bindings that do not
 * expose lifecycle state keep their existing contract; an explicit non-live
 * state hides the remote control so it cannot act for a finished session.
 */
export function isActiveSessionPowerSession(session: unknown): boolean {
  if (!session || typeof session !== "object") return false;
  const state = (session as { state?: unknown }).state;
  return state === undefined || state === "live";
}

export type RemotePowerControlState = Readonly<{
  requestVisible: boolean;
  requestEnabled: boolean;
  cancelVisible: boolean;
  retryReleaseVisible: boolean;
  hostPowerVisible: boolean;
}>;

/**
 * Request/cancel affordances are denied once the host session is disconnected.
 * Retry release stays available because it cleans up a lease that may still be
 * outstanding after the connection ended.
 */
export function remotePowerControlState(snapshot: SessionPowerSnapshot): RemotePowerControlState {
  const { availability, phase, hostPower } = snapshot;
  const disconnected = availability === "disconnected";
  return {
    requestVisible: !disconnected && phase !== "held",
    requestEnabled: availability === "allowed" && (phase === "idle" || phase === "acquireFailed"),
    cancelVisible: !disconnected && (phase === "requesting" || phase === "held"),
    retryReleaseVisible: phase === "releaseFailed",
    hostPowerVisible: availability === "allowed" && hostPower !== undefined,
  };
}
