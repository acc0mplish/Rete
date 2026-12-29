import {
  captureDenial, createSyntheticCaptureCapability, invalidateCaptureCapability,
  onCaptureInvalidated, syntheticCaptureGrant,
  type CaptureCapability, type CaptureDenial, type CaptureScope,
} from "./capture-access.ts";
import type { Region } from "./capture-annotation.ts";
import { ocrProfileDenial, type OcrProfileSource } from "./ocr-profile.ts";

export type OcrAction = "recognize" | "copy";
export type OcrDenial = CaptureDenial | "optIn" | "recognizer" | "clipboard" | "region" |
  "noResult" | "busy" | "cancelled" | "failed" | "empty";
export type OcrOutcome = OcrDenial | "recognized" | "copied";
export type OcrAudit = Readonly<{
  action: OcrAction;
  decision: "allowed" | "refused";
  outcome: OcrOutcome;
}>;

// Only the profile boundary can issue a production OCR capability. The original
// grant still owns the canvas, capture decisions and clipboard decisions.
const profiled = new WeakSet<CaptureCapability>();

export function observeOcrCapability(
  original: CaptureCapability,
  profile: OcrProfileSource,
  publish: (capability: CaptureCapability | undefined) => void,
): (() => void) | undefined {
  const built = import.meta.env?.VITE_RETE_SCREEN_OCR === "1";
  if (!built) return;

  const grant = syntheticCaptureGrant(original);
  if (!grant) return;
  let scoped: CaptureCapability | undefined;
  let observing = false;
  const allowed = () => observing && syntheticCaptureGrant(original) === grant &&
    ocrProfileDenial(built, profile) === undefined;

  function revoke() {
    const revoked = scoped;
    scoped = undefined;
    if (revoked) {
      invalidateCaptureCapability(revoked);
      publish(undefined);
    }
  }

  const refresh = () => {
    if (!allowed()) {
      revoke();
    } else if (!scoped) {
      const capability: CaptureCapability = createSyntheticCaptureCapability({
        ...grant,
        current: () => scoped === capability && allowed() ? grant.current() : undefined,
      });
      profiled.add(capability);
      scoped = capability;
      publish(capability);
    }
  };

  let unsubscribe: () => void;
  try {
    unsubscribe = profile.subscribe(refresh);
  } catch {
    return;
  }
  if (typeof unsubscribe !== "function") return;
  observing = true;
  const detach = onCaptureInvalidated(original, revoke);
  refresh();
  return () => {
    observing = false;
    detach();
    revoke();
    try { unsubscribe(); } catch { /* The capability has already been withdrawn. */ }
  };
}

export function ocrAuthority(capability: CaptureCapability | undefined, scope: CaptureScope | undefined) {
  const grant = capability && (!import.meta.env || profiled.has(capability))
    ? syntheticCaptureGrant(capability)
    : undefined;
  const source = grant?.canvas;
  const width = source?.width;
  const height = source?.height;
  return {
    source, width, height,
    subscribe: grant?.subscribe,
    denial(action: OcrAction): OcrDenial | undefined {
      if (!capability || !grant || !scope || !source ||
          syntheticCaptureGrant(capability) !== grant ||
          source.width !== width || source.height !== height ||
          source.ownerDocument.hidden ||
          scope.sessionId !== grant.scope.sessionId || scope.surfaceId !== grant.scope.surfaceId ||
          scope.grantId !== grant.scope.grantId) return "inactive";
      try {
        const state = grant.current();
        const capture = captureDenial(scope, source, state && {
          ...state, copyModule: "allow", copyPolicy: "allow",
        });
        if (capture) return capture;
        if (action === "copy" && (state?.copyModule !== "allow" || state.copyPolicy !== "allow")) {
          return "clipboard";
        }
      } catch {
        return "unavailable";
      }
    },
  };
}

export function validOcrRegion(region: Region, width: number, height: number): boolean {
  return [region.x, region.y, region.width, region.height].every(Number.isSafeInteger) &&
    region.x >= 0 && region.y >= 0 && region.width > 0 && region.height > 0 &&
    region.width <= width - region.x && region.height <= height - region.y;
}
