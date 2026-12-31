import type { MinimapApprovalProvider } from "./minimap-session.ts";
import type { RegionCaptureProvider } from "./region-capture-session.ts";

/**
 * Trusted in-process evidence for the currently bound live surface.
 * `surfaceEpoch` is an immutable token captured by the trusted provider when
 * the surface was bound. The same token object must be observed on the live
 * surface; providers must never relabel stale grants with a newer epoch.
 */
export type LiveSurfaceSnapshot = {
  screen: object;
  display: object;
  displayIndex: number;
  surfaceEpoch?: object;
  minimap?: MinimapApprovalProvider;
  region?: RegionCaptureProvider;
  watermark?: {
    source: "host";
    applied: boolean;
    observedAt: number;
    expiresAt: number;
  };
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
    isSafeTimestamp(evidence.expiresAt)
  ) {
    const { observedAt, expiresAt: boundExpiresAt } = evidence;
    const notFuture = observedAt <= now;
    const fresh = now - observedAt <= WATERMARK_MAX_WINDOW_MS;
    const boundedWindow =
      boundExpiresAt > observedAt &&
      boundExpiresAt - observedAt <= WATERMARK_MAX_WINDOW_MS;
    const unexpired = boundExpiresAt > now;
    if (notFuture && fresh && boundedWindow && unexpired) {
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
