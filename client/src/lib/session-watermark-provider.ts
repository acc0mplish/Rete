import type { HostWatermarkEvidence, LiveSurfaceSnapshot } from "./live-surface.ts";
import type { SessionServicesProvider, SessionServicesSnapshot } from "./session-services.ts";

const MAX_WINDOW_MS = 15_000;

type WatermarkSession = {
  readonly state?: unknown;
  readonly kind?: unknown;
  readonly mode?: unknown;
  readonly viewOnly?: unknown;
  readonly viewOnlyPending?: unknown;
  readonly viewOnlyLocked?: unknown;
  readonly closedReason?: unknown;
  readonly qualityConnection?: unknown;
  readonly transportEpoch?: unknown;
  readonly surfaceEpoch?: unknown;
  readonly screen?: unknown;
  readonly displays?: unknown;
  readonly currentDisplay?: unknown;
  readonly shown?: unknown;
  readonly hostWatermark?: unknown;
  readonly subscribe?: (listener: () => void) => () => void;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isSafe = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
const isIndex = (value: unknown): value is number => isSafe(value) && value >= 0;

function live(session: WatermarkSession): boolean {
  try {
    if (!isObject(session)) return false;
    if (session.kind !== undefined && session.kind !== null && session.kind !== "desktop") return false;
    if (session.state !== "live") return false;
    if (session.mode !== undefined && session.mode !== null && session.mode !== "desktop") return false;
    if (session.viewOnly || session.viewOnlyPending || session.viewOnlyLocked) return false;
    if (session.closedReason != null) return false;
    if (session.qualityConnection == null || session.transportEpoch == null) return false;
    if (!isObject(session.screen) || !Array.isArray(session.displays)) return false;
    if (!isIndex(session.currentDisplay) || !isObject(session.displays[session.currentDisplay])) return false;
    return true;
  } catch {
    return false;
  }
}

/** Normalize one host report; malformed or mismatched evidence becomes absent. */
function readEvidence(session: WatermarkSession): HostWatermarkEvidence | undefined {
  try {
    const raw = session.hostWatermark;
    if (!isObject(raw) || raw.source !== "host") return undefined;
    const {
      applied, observedAt, expiresAt, receivedAt, organization, sessionReference,
      display, generation, frame, trace, proof,
    } = raw;
    if (typeof applied !== "boolean" || !isSafe(observedAt) || !isSafe(expiresAt)) return undefined;
    let receipt: number | undefined;
    if (receivedAt !== undefined) {
      // Received evidence binds expiry to the client's own receipt clock so
      // host clock skew cannot make a fresh report unknown or already expired.
      if (!isIndex(receivedAt) || expiresAt <= receivedAt || expiresAt - receivedAt > MAX_WINDOW_MS) return undefined;
      receipt = receivedAt;
    } else if (expiresAt <= observedAt || expiresAt - observedAt > MAX_WINDOW_MS) {
      return undefined;
    }
    if (!isIndex(organization) || !isSafe(sessionReference) || sessionReference < 1) return undefined;
    if (!isIndex(display) || !isSafe(generation) || generation < 1 || !isSafe(frame) || frame < 1) return undefined;
    if (!isIndex(trace) || proof !== "encoderAccepted") return undefined;
    if (applied && (organization === 0 || trace === 0)) return undefined;
    const current = session.currentDisplay;
    const shown = session.shown;
    if (display !== current || !Array.isArray(shown) || shown.length !== 1 || shown[0] !== current) {
      return undefined;
    }
    return Object.freeze({
      source: "host",
      applied,
      observedAt,
      expiresAt,
      ...(receipt !== undefined ? { receivedAt: receipt } : {}),
      organization,
      sessionReference,
      display,
      generation,
      frame,
      trace,
      proof: "encoderAccepted",
    });
  } catch {
    return undefined;
  }
}

function sameEvidence(a: HostWatermarkEvidence | undefined, b: HostWatermarkEvidence | undefined): boolean {
  if (a === b) return true;
  if (!a || !b) return false;
  return a.source === b.source && a.applied === b.applied &&
    a.observedAt === b.observedAt && a.expiresAt === b.expiresAt &&
    a.receivedAt === b.receivedAt &&
    a.organization === b.organization && a.sessionReference === b.sessionReference &&
    a.display === b.display && a.generation === b.generation && a.frame === b.frame &&
    a.trace === b.trace && a.proof === b.proof;
}

/**
 * Session services provider carrying only host-reported watermark evidence.
 * It never invents a report; absent, malformed, expired or display-mismatched
 * evidence stays absent so the UI falls back to unknown.
 */
export function createSessionWatermarkProvider(session: WatermarkSession): SessionServicesProvider {
  let cached: {
    session: WatermarkSession;
    qualityConnection: unknown;
    transportEpoch: unknown;
    screen: object;
    display: object;
    displayIndex: number;
    surfaceEpoch: unknown;
    evidence: HostWatermarkEvidence | undefined;
    snapshot: SessionServicesSnapshot;
  } | null = null;

  function getSnapshot(): SessionServicesSnapshot | null {
    if (!live(session)) return null;
    try {
      const displayIndex = session.currentDisplay as number;
      const screen = session.screen as object;
      const display = (session.displays as readonly unknown[])[displayIndex] as object;
      const normalized = readEvidence(session);
      const surfaceEpoch = session.surfaceEpoch;
      if (
        cached &&
        cached.session === session &&
        cached.qualityConnection === session.qualityConnection &&
        cached.transportEpoch === session.transportEpoch &&
        cached.screen === screen &&
        cached.display === display &&
        cached.displayIndex === displayIndex &&
        cached.surfaceEpoch === surfaceEpoch &&
        sameEvidence(cached.evidence, normalized)
      ) {
        return cached.snapshot;
      }
      const evidence = sameEvidence(cached?.evidence, normalized) ? cached?.evidence : normalized;
      const surface: LiveSurfaceSnapshot = {
        screen,
        display,
        displayIndex,
        ...(isObject(surfaceEpoch) ? { surfaceEpoch } : {}),
        ...(evidence ? { watermark: evidence } : {}),
      };
      const snapshot: SessionServicesSnapshot = Object.freeze({
        session: session as unknown as SessionServicesSnapshot["session"],
        qualityConnection: session.qualityConnection,
        transportEpoch: session.transportEpoch,
        surface: Object.freeze(surface),
      });
      cached = {
        session,
        qualityConnection: session.qualityConnection,
        transportEpoch: session.transportEpoch,
        screen,
        display,
        displayIndex,
        surfaceEpoch,
        evidence,
        snapshot,
      };
      return snapshot;
    } catch {
      return null;
    }
  }

  return {
    getSnapshot,
    subscribe(listener: () => void): () => void {
      try {
        if (typeof session.subscribe !== "function") return () => {};
        const off = session.subscribe(listener);
        return typeof off === "function" ? off : () => {};
      } catch {
        return () => {};
      }
    },
  };
}
