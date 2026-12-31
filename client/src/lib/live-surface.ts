import type { MinimapApprovalProvider } from "./minimap-session.ts";
import type { RegionCaptureProvider } from "./region-capture-session.ts";

/**
 * Trusted in-process evidence for the currently bound live surface.
 * `surfaceEpoch` is an immutable token captured by the trusted provider when
 * the surface was bound. The same token object must be observed on the live
 * surface; providers must never relabel stale grants with a newer epoch.
 */
/** Host evidence for the current live surface. Identity fields are present on
 * real host application reports and absent on legacy synthetic fixtures. */
export type HostWatermarkEvidence = {
  source: "host";
  applied: boolean;
  /** Host wall-clock observation time (informational on received evidence). */
  observedAt: number;
  /** Local wall-clock expiry bound at receipt (`receivedAt + host ttl`). */
  expiresAt: number;
  /** Local wall-clock receipt time; present on reports received from a host. */
  receivedAt?: number;
  organization?: number;
  sessionReference?: number;
  display?: number;
  generation?: number;
  frame?: number;
  trace?: number;
  proof?: "encoderAccepted";
};

export type LiveSurfaceSnapshot = {
  screen: object;
  display: object;
  displayIndex: number;
  surfaceEpoch?: object;
  minimap?: MinimapApprovalProvider;
  region?: RegionCaptureProvider;
  watermark?: HostWatermarkEvidence;
};

export type LiveSurfaceSelection = {
  minimap?: MinimapApprovalProvider;
  region?: RegionCaptureProvider;
  watermark: "unknown" | "applied" | "inactive";
  expiresAt: number | null;
};

const WATERMARK_MAX_WINDOW_MS = 15_000;

function isObject(value: unknown): value is object {
  return typeof value === "object" && value !== null;
}

function isSafeTimestamp(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value);
}

/**
 * Select read-only evidence for the current live surface from a bound snapshot.
 * Returns undefined unless the current surface is live, has exactly one shown
 * display, and is identical (by object identity and indices) to the bound
 * evidence. Never migrates or grants.
 *
 * When either `current.surfaceEpoch` or `bound.surfaceEpoch` is defined, both
 * must be non-null objects that are identical by reference; otherwise no
 * capabilities or status are granted. Legacy callers supplying neither keep
 * the previous behavior. The trusted provider must capture the epoch token as
 * an immutable object at bind time and never relabel stale grants with it.
 */
export function selectLiveSurface(
  current: {
    state: string;
    screen: object | null;
    currentDisplay: number;
    displays: readonly object[];
    shown: readonly number[];
    surfaceEpoch?: object;
  },
  bound: LiveSurfaceSnapshot | undefined,
  now: number,
): LiveSurfaceSelection | undefined {
  if (!current || !bound) return undefined;
  if (current.surfaceEpoch !== undefined || bound.surfaceEpoch !== undefined) {
    if (!isObject(current.surfaceEpoch) || !isObject(bound.surfaceEpoch)) return undefined;
    if (current.surfaceEpoch !== bound.surfaceEpoch) return undefined;
  }
  if (current.state !== "live") return undefined;
  if (!isObject(current.screen) || !isObject(bound.screen)) return undefined;
  if (bound.screen !== current.screen) return undefined;
  if (!Array.isArray(current.displays)) return undefined;
  if (!isSafeTimestamp(current.currentDisplay) || current.currentDisplay < 0) return undefined;
  if (!isSafeTimestamp(bound.displayIndex) || bound.displayIndex < 0) return undefined;
  if (bound.displayIndex !== current.currentDisplay) return undefined;
  if (!isObject(bound.display)) return undefined;
  if (current.displays[bound.displayIndex] !== bound.display) return undefined;
  if (!Array.isArray(current.shown) || current.shown.length !== 1) return undefined;
  if (!isSafeTimestamp(current.shown[0]) || current.shown[0] !== current.currentDisplay) return undefined;

  let watermark: LiveSurfaceSelection["watermark"] = "unknown";
  let expiresAt: number | null = null;
  const evidence = bound.watermark;
  if (
    evidence &&
    typeof evidence === "object" &&
    evidence.source === "host" &&
    typeof evidence.applied === "boolean" &&
    isSafeTimestamp(now) &&
    isSafeTimestamp(evidence.observedAt) &&
    isSafeTimestamp(evidence.expiresAt) &&
    validWatermarkIdentity(evidence, current.currentDisplay)
  ) {
    const { observedAt, expiresAt: boundExpiresAt, receivedAt } = evidence;
    const unexpired = boundExpiresAt > now;
    let fresh = false;
    if (receivedAt !== undefined) {
      // Client-bound receipt time: never compare host wall clock to Date.now.
      fresh =
        isSafeTimestamp(receivedAt) &&
        receivedAt >= 0 &&
        boundExpiresAt > receivedAt &&
        boundExpiresAt - receivedAt <= WATERMARK_MAX_WINDOW_MS;
    } else {
      fresh =
        observedAt <= now &&
        now - observedAt <= WATERMARK_MAX_WINDOW_MS &&
        boundExpiresAt > observedAt &&
        boundExpiresAt - observedAt <= WATERMARK_MAX_WINDOW_MS;
    }
    if (fresh && unexpired) {
      watermark = evidence.applied ? "applied" : "inactive";
      expiresAt = boundExpiresAt;
    }
  }

  return {
    minimap: bound.minimap,
    region: bound.region,
    watermark,
    expiresAt,
  };
}

/**
 * Optional report identity fields must be internally consistent and, when a
 * display is named, must match the currently shown display. Legacy evidence
 * without identity fields keeps its previous behavior.
 */
function validWatermarkIdentity(evidence: HostWatermarkEvidence, currentDisplay: number): boolean {
  const hasIdentity =
    evidence.organization !== undefined ||
    evidence.sessionReference !== undefined ||
    evidence.display !== undefined ||
    evidence.generation !== undefined ||
    evidence.frame !== undefined ||
    evidence.trace !== undefined ||
    evidence.proof !== undefined;
  if (!hasIdentity) return true;
  const nonNegative = (value: unknown): value is number =>
    isSafeTimestamp(value) && value >= 0;
  const positive = (value: unknown): value is number =>
    isSafeTimestamp(value) && value >= 1;
  if (!nonNegative(evidence.organization) || !positive(evidence.sessionReference)) return false;
  if (!nonNegative(evidence.display) || !positive(evidence.generation) || !positive(evidence.frame)) {
    return false;
  }
  if (!nonNegative(evidence.trace) || evidence.proof !== "encoderAccepted") return false;
  if (evidence.applied && (evidence.organization === 0 || evidence.trace === 0)) return false;
  if (evidence.display !== currentDisplay) return false;
  return true;
}

export type LiveSurfaceWatermarkEvidence = NonNullable<LiveSurfaceSnapshot["watermark"]>;

export type LiveSurfaceWatermarkLifecycle = {
  readonly evidence: LiveSurfaceWatermarkEvidence;
  readonly expiresAt: number;
  /** Monotonic deadline fixed when this evidence identity was first observed. */
  readonly deadline: number;
  readonly expired: boolean;
};

export type LiveSurfaceWatermarkObservation =
  | { status: "none"; lifecycle: undefined; expiresAt: null; remainingMs: 0 }
  | { status: "active"; lifecycle: LiveSurfaceWatermarkLifecycle; expiresAt: number; remainingMs: number }
  | { status: "expired"; lifecycle: LiveSurfaceWatermarkLifecycle; expiresAt: number; remainingMs: 0 };

/**
 * Track one host watermark evidence object across wall-clock changes and
 * throttled timers. The monotonic deadline is derived once from the original
 * expiry, capped by the selector's maximum window, and never extended for the
 * same evidence identity. Expiry is also checked against the wall clock, so a
 * forward jump expires immediately while a rollback cannot revive expired
 * evidence. A distinct evidence object starts a fresh lifecycle.
 */
export function reconcileWatermarkLifecycle(
  previous: LiveSurfaceWatermarkLifecycle | undefined,
  evidence: LiveSurfaceSnapshot["watermark"] | undefined,
  wallNow: number,
  monotonicNow: number,
): LiveSurfaceWatermarkObservation {
  if (
    !isObject(evidence) ||
    !isSafeTimestamp(wallNow) ||
    !Number.isFinite(monotonicNow)
  ) {
    return { status: "none", lifecycle: undefined, expiresAt: null, remainingMs: 0 };
  }
  const host = evidence as {
    source?: unknown;
    applied?: unknown;
    observedAt?: unknown;
    expiresAt?: unknown;
    receivedAt?: unknown;
  };
  const { source, applied, observedAt, expiresAt, receivedAt } = host;
  const boundedReceipt =
    receivedAt !== undefined &&
    isSafeTimestamp(receivedAt) &&
    (receivedAt as number) >= 0 &&
    isSafeTimestamp(expiresAt) &&
    expiresAt > receivedAt &&
    (expiresAt as number) - (receivedAt as number) <= WATERMARK_MAX_WINDOW_MS;
  const boundedLegacy =
    receivedAt === undefined &&
    isSafeTimestamp(observedAt) &&
    isSafeTimestamp(expiresAt) &&
    expiresAt > observedAt &&
    (expiresAt as number) - (observedAt as number) <= WATERMARK_MAX_WINDOW_MS;
  if (
    source !== "host" ||
    typeof applied !== "boolean" ||
    !isSafeTimestamp(observedAt) ||
    !isSafeTimestamp(expiresAt) ||
    (!boundedReceipt && !boundedLegacy)
  ) {
    return { status: "none", lifecycle: undefined, expiresAt: null, remainingMs: 0 };
  }
  const key = evidence as LiveSurfaceWatermarkEvidence;
  let lifecycle: LiveSurfaceWatermarkLifecycle;
  if (previous && previous.evidence === key) {
    lifecycle = previous;
  } else {
    const remainingWall = expiresAt - wallNow;
    if (remainingWall <= 0) {
      const expiredLifecycle: LiveSurfaceWatermarkLifecycle = {
        evidence: key,
        expiresAt,
        deadline: monotonicNow,
        expired: true,
      };
      return {
        status: "expired",
        lifecycle: expiredLifecycle,
        expiresAt,
        remainingMs: 0,
      };
    }
    lifecycle = {
      evidence: key,
      expiresAt,
      deadline: monotonicNow + Math.min(remainingWall, WATERMARK_MAX_WINDOW_MS),
      expired: false,
    };
  }
  const remainingMonotonic = lifecycle.deadline - monotonicNow;
  const remainingWall = lifecycle.expiresAt - wallNow;
  if (lifecycle.expired || remainingMonotonic <= 0 || remainingWall <= 0) {
    const expiredLifecycle: LiveSurfaceWatermarkLifecycle = lifecycle.expired ? lifecycle : {
      evidence: lifecycle.evidence,
      expiresAt: lifecycle.expiresAt,
      deadline: lifecycle.deadline,
      expired: true,
    };
    return {
      status: "expired",
      lifecycle: expiredLifecycle,
      expiresAt: lifecycle.expiresAt,
      remainingMs: 0,
    };
  }
  return {
    status: "active",
    lifecycle,
    expiresAt: lifecycle.expiresAt,
    remainingMs: Math.min(remainingMonotonic, remainingWall),
  };
}

/**
 * Demote a host watermark selection once its lifecycle has expired. This only
 * removes freshness; it never promotes an unknown or preview selection.
 */
export function applyWatermarkLifecycle(
  selection: LiveSurfaceSelection | undefined,
  observation: LiveSurfaceWatermarkObservation | undefined,
): LiveSurfaceSelection | undefined {
  if (!selection || !observation || observation.status !== "expired") return selection;
  if (selection.watermark === "unknown") return selection;
  return {
    minimap: selection.minimap,
    region: selection.region,
    watermark: "unknown",
    expiresAt: null,
  };
}
