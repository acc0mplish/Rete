import type { SessionPowerOwner } from "./session-power-owner.ts";
import type { SessionPrintBinding } from "./session-print-session.ts";
import type { SessionOcrBinding } from "../components/ScreenOcrSession.ts";
import type { LiveSurfaceSnapshot } from "./live-surface.ts";

/** Structural session fields required to validate services for an active session. */
export type SessionServicesSession = Readonly<{
  kind?: unknown;
  state?: unknown;
  mode?: unknown;
  viewOnly?: unknown;
  viewOnlyPending?: unknown;
  viewOnlyLocked?: unknown;
  qualityConnection?: unknown;
  transportEpoch?: unknown;
}>;

/** Snapshot supplied in-process for one exact session object and captured connection. */
export type SessionServicesSnapshot = Readonly<{
  session: SessionServicesSession;
  qualityConnection: unknown;
  transportEpoch: unknown;
  ocr?: SessionOcrBinding;
  print?: SessionPrintBinding;
  powerOwner?: SessionPowerOwner;
  surface?: LiveSurfaceSnapshot;
}>;

export type SessionServices = SessionServicesSnapshot;

/** Host-supplied store. Identity and subscriptions must be stable until the snapshot changes. */
export type SessionServicesProvider = Readonly<{
  getSnapshot(): SessionServicesSnapshot | null;
  subscribe(listener: () => void): () => void;
}>;

/**
 * Select services only for the exact active session and its unchanged, non-null
 * connection/transport, while the session is a normal, live desktop session.
 */
export function selectSessionServices<S extends SessionServicesSession>(
  current: S | null | undefined,
  snapshot: SessionServicesSnapshot | null | undefined,
): (SessionServices & { session: S }) | null {
  if (!current || !snapshot) return null;
  if (snapshot.session !== current) return null;
  if (current.kind !== undefined && current.kind !== null && current.kind !== "desktop") return null;
  if (current.state !== "live") return null;
  if (current.mode !== "desktop") return null;
  if (current.viewOnly || current.viewOnlyPending || current.viewOnlyLocked) return null;
  const { qualityConnection, transportEpoch } = snapshot;
  if (qualityConnection == null || transportEpoch == null) return null;
  if (current.qualityConnection !== qualityConnection || current.transportEpoch !== transportEpoch) return null;
  return snapshot as SessionServices & { session: S };
}
