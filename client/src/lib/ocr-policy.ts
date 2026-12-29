import {
  captureDenial, syntheticCaptureGrant,
  type CaptureCapability, type CaptureDenial, type CaptureScope,
} from "./capture-access.ts";
import type { Region } from "./capture-annotation.ts";

export type OcrAction = "recognize" | "copy";
export type OcrDenial = CaptureDenial | "optIn" | "recognizer" | "clipboard" | "region" |
  "noResult" | "busy" | "cancelled" | "failed" | "empty";
export type OcrOutcome = OcrDenial | "recognized" | "copied";
export type OcrAudit = Readonly<{
  action: OcrAction;
  decision: "allowed" | "refused";
  outcome: OcrOutcome;
}>;

export function ocrAuthority(capability: CaptureCapability | undefined, scope: CaptureScope | undefined) {
  const grant = capability && syntheticCaptureGrant(capability);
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
