import {
  captureDenial, onCaptureInvalidated, syntheticCaptureGrant,
  type CaptureCapability,
} from "./capture-access.ts";
import { createMinimapFrameCapability, type MinimapFrameCapability } from "./minimap-frame.ts";

export type MinimapApproval = Readonly<{
  sessionId: string;
  surfaceId: string;
  capability: CaptureCapability;
}>;

/**
 * Bridge one current capture approval into a one-shot minimap frame grant.
 * Only the approved scope, the received canvas, and live capture policy decide
 * access; element visibility is never treated as a grant.
 */
export function createMinimapApproval(
  approval: MinimapApproval,
  screen: HTMLDivElement,
): MinimapFrameCapability | undefined {
  const { capability, sessionId, surfaceId } = approval;
  const grant = syntheticCaptureGrant(capability);
  if (!grant || !sessionId || !surfaceId ||
      grant.scope.sessionId !== sessionId || grant.scope.surfaceId !== surfaceId) return undefined;
  const canvas = grant.canvas;
  if (!canvas || !screen.contains(canvas)) return undefined;

  const authorized = () =>
    syntheticCaptureGrant(capability) === grant &&
    grant.scope.sessionId === sessionId && grant.scope.surfaceId === surfaceId &&
    screen.contains(canvas) &&
    captureDenial(grant.scope, canvas, grant.current()) === undefined;

  return createMinimapFrameCapability({
    sessionId,
    screen,
    canvas,
    isAuthorized: () => {
      try { return authorized(); } catch { return false; }
    },
    subscribeRevocation(revoke) {
      let released = false;
      let releaseInvalidation: (() => void) | undefined;
      let releaseChanges: (() => void) | undefined;
      const release = () => {
        if (released) return;
        released = true;
        const changes = releaseChanges;
        const invalidation = releaseInvalidation;
        releaseChanges = undefined;
        releaseInvalidation = undefined;
        try { changes?.(); } finally { invalidation?.(); }
      };
      const changed = () => {
        if (!released) revoke();
      };
      try {
        releaseInvalidation = onCaptureInvalidated(capability, changed);
        const changes = grant.subscribe(changed);
        if (typeof changes !== "function") {
          throw new Error("Capture approval subscription unavailable");
        }
        if (released) changes();
        else releaseChanges = changes;
      } catch (error) {
        release();
        throw error;
      }
      return release;
    },
  });
}
