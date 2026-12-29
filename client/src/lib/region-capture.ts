import {
  captureDenial, invalidateCaptureCapability, onCaptureInvalidated, syntheticCaptureGrant,
  type CaptureCapability, type CaptureDenial, type CaptureScope,
} from "./capture-access.ts";
import { drawMark, type Mark, type Region } from "./capture-annotation.ts";

// Preparation may wait, but gets no pixels. Commit must synchronously consume the
// borrowed canvas, and must not retain it or schedule any later pixel transfer.
export type CaptureClipboard = Readonly<{
  prepare: (signal: AbortSignal) => Promise<(image: HTMLCanvasElement) => undefined>;
}>;

export type CaptureOutcome = CaptureDenial | "copied" | "cancelled" | "copyFailed";
const MAX_MARKS = 128;

function clear(canvas: HTMLCanvasElement) {
  canvas.hidden = true;
  canvas.width = 0;
  canvas.height = 0;
}

export function bindRegionCapture(
  target: HTMLCanvasElement,
  scope: CaptureScope,
  capability: CaptureCapability,
  clipboard: CaptureClipboard,
  report: (outcome: CaptureOutcome) => void,
) {
  const grant = syntheticCaptureGrant(capability);
  const source = grant?.canvas;
  const doc = target.ownerDocument;
  const width = source?.width;
  const height = source?.height;
  let stopped = false;
  let failure: CaptureOutcome = "cancelled";
  let release: (() => void) | undefined;
  let pending: AbortController | undefined;
  let region: Region | undefined;
  let frame: HTMLCanvasElement | undefined;
  let markCount = 0;
  let detach: (() => void) | undefined;

  function dispose(invalidate = false) {
    if (stopped) return;
    stopped = true;
    detach?.();
    detach = undefined;
    region = undefined;
    if (frame) clear(frame);
    frame = undefined;
    if (target !== source) clear(target);
    if (invalidate) invalidateCaptureCapability(capability);
    pending?.abort();
    doc.removeEventListener("visibilitychange", visibility);
    doc.defaultView?.removeEventListener("pagehide", background);
    try { release?.(); } catch { /* Pixels have already been discarded. */ }
    release = undefined;
  }

  function stop(reason: CaptureOutcome, invalidate = false) {
    if (stopped) return;
    failure = reason;
    dispose(invalidate);
    report(reason);
  }

  function check(): boolean {
    if (stopped) return false;
    try {
      const Canvas = doc.defaultView?.HTMLCanvasElement;
      const reason = grant && Canvas && source instanceof Canvas && syntheticCaptureGrant(capability) === grant &&
        target !== source && source.ownerDocument === doc && target.isConnected && !doc.hidden &&
        scope.sessionId === grant.scope.sessionId && scope.surfaceId === grant.scope.surfaceId &&
        scope.grantId === grant.scope.grantId
        ? captureDenial(grant.scope, source, grant.current())
        : "inactive";
      if (stopped) return false;
      if (reason || source?.width !== width || source?.height !== height) {
        stop(reason ?? "inactive", release !== undefined);
      }
    } catch {
      stop("unavailable", release !== undefined);
    }
    return !stopped;
  }

  function background() { stop("inactive", true); }
  function visibility() { if (doc.hidden) background(); }

  function paint(ctx: CanvasRenderingContext2D, crop: Region) {
    if (!frame || !check()) return false;
    ctx.clearRect(0, 0, crop.width, crop.height);
    ctx.drawImage(frame, crop.x, crop.y, crop.width, crop.height, 0, 0, crop.width, crop.height);
    return check();
  }

  function fullRegion() {
    return { x: 0, y: 0, width: width ?? 0, height: height ?? 0 };
  }

  function render(next: Region | undefined, color: string) {
    if (pending || !check()) return;
    if (next && width && height && (![next.x, next.y, next.width, next.height].every(Number.isInteger) ||
        next.x < 0 || next.y < 0 || next.width <= 0 || next.height <= 0 ||
        next.x + next.width > width || next.y + next.height > height)) return;
    try {
      region = next && { ...next };
      const ctx = target.getContext("2d");
      if (!ctx || !paint(ctx, fullRegion())) {
        stop("unavailable");
        return;
      }
      if (region) {
        ctx.strokeStyle = color;
        ctx.lineWidth = 2;
        ctx.setLineDash([6, 4]);
        ctx.strokeRect(region.x, region.y, region.width, region.height);
        ctx.setLineDash([]);
      }
    } catch {
      stop("unavailable");
    }
  }

  if (target !== source) clear(target);
  if (grant) detach = onCaptureInvalidated(capability, () => stop("inactive"));
  if (check() && grant && source && width && height) {
    try {
      const unsubscribe = grant.subscribe(check);
      if (stopped) {
        unsubscribe();
      } else if (typeof unsubscribe !== "function") {
        stop("unavailable", true);
      } else {
        release = unsubscribe;
        doc.addEventListener("visibilitychange", visibility);
        doc.defaultView?.addEventListener("pagehide", background);
        if (check()) {
          frame = doc.createElement("canvas");
          frame.width = width;
          frame.height = height;
          const ctx = frame.getContext("2d");
          if (!ctx) throw new Error("Capture context unavailable");
          ctx.drawImage(source, 0, 0);
          if (!stopped) {
            target.width = width;
            target.height = height;
            render(undefined, "");
            if (!stopped) target.hidden = false;
          }
        }
      }
    } catch {
      stop("unavailable", true);
    }
  }

  return {
    dispose: () => dispose(),
    cancel: () => stop("cancelled"),
    render,
    annotate(mark: Mark, color: string) {
      if (pending || !check() || markCount >= MAX_MARKS) return;
      try {
        const ctx = frame?.getContext("2d");
        if (!ctx) return stop("unavailable");
        drawMark(ctx, mark, color);
        markCount++;
        render(region, color);
      } catch {
        stop("unavailable");
      }
    },
    async copy(_color: string): Promise<CaptureOutcome> {
      if (pending) return "copyFailed";
      if (!check()) return failure;
      const request = new AbortController();
      pending = request;
      const crop = region ?? fullRegion();
      let image: HTMLCanvasElement | undefined;
      try {
        const commit = await clipboard.prepare(request.signal);
        if (!check()) return failure;
        image = doc.createElement("canvas");
        image.width = crop.width;
        image.height = crop.height;
        const ctx = image.getContext("2d");
        if (!ctx || !paint(ctx, crop)) return stopped ? failure : "copyFailed";
        commit(image);
        return check() ? "copied" : failure;
      } catch {
        return check() ? "copyFailed" : failure;
      } finally {
        if (image) clear(image);
        pending = undefined;
      }
    },
  };
}
