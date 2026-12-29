import { stylusBlockReason, stylusSample } from "./stylus.ts";
import type { MockStylusHost, StylusBounds, StylusGate, StylusSample } from "./stylus.ts";

type CancelReason = NonNullable<ReturnType<typeof stylusBlockReason>>
  | "connection-changed" | "pointer-cancel" | "pointer-left" | "capture-lost"
  | "invalid-sample" | "window-blur" | "document-hidden" | "disposed";

export type StylusMetadata = { host: MockStylusHost; gesture: number } & (
  | { phase: "down" | "move" | "up"; sample: StylusSample }
  | { phase: "cancel"; reason: CancelReason }
);

type Gesture = {
  pointerId: number;
  gesture: number;
  host: MockStylusHost;
  bounds: StylusBounds;
  time: number;
};

const pointerEvents = [
  "pointerdown", "pointermove", "pointerup", "pointercancel", "pointerleave",
  "lostpointercapture",
] as const;

// Only the isolated fixture imports this adapter. Receiver records stay in memory.
export function attachStylusSurface(surface: HTMLElement, initialGate: StylusGate) {
  const document = surface.ownerDocument;
  const view = document.defaultView;
  const Pointer = view?.PointerEvent;
  const compiled = initialGate.compiled === true;
  const listeners = new AbortController();
  const options = { passive: true, signal: listeners.signal };
  const seen = new WeakSet<PointerEvent>();
  const records: StylusMetadata[] = [];
  let gate = { ...initialGate };
  let active: Gesture | null = null;
  let serial = 0;
  let disposed = false;
  let lastGestureEvent = -Infinity;
  let validAfter = -Infinity;

  function reason() {
    return stylusBlockReason({
      ...gate,
      surfaceApproved: gate.surfaceApproved === true && surface.isConnected,
      pointerEventsSupported: gate.pointerEventsSupported === true && typeof Pointer === "function",
    });
  }

  function receiveMockMetadata(entry: StylusMetadata) {
    if (records.length === 256) records.shift();
    records.push(entry);
  }

  function cancel(reason: CancelReason) {
    if (!active) return;
    const { host, gesture } = active;
    lastGestureEvent = Math.max(active.time, view?.performance.now() ?? active.time);
    active = null;
    receiveMockMetadata({ host, gesture, phase: "cancel", reason });
  }

  function handle(event: PointerEvent) {
    if (!Pointer || !(event instanceof Pointer) || event.isTrusted
      || event.target !== surface || event.pointerType !== "pen" || seen.has(event)) return;
    seen.add(event);

    const blocked = reason();
    if (blocked) {
      cancel(blocked);
      return;
    }
    const { type, pointerId, timeStamp } = event;
    if (!Number.isSafeInteger(pointerId) || pointerId < 0 || !Number.isFinite(timeStamp)) return;
    // A queued event can share a rounded timestamp with the gate transition.
    if (timeStamp <= validAfter) return;
    if (type === "pointerdown") {
      if (active || timeStamp < lastGestureEvent || event.button !== 0 || gate.host === "unsupported") return;
      const bounds = surface.getBoundingClientRect();
      const sample = stylusSample(event, bounds, false);
      if (!sample?.contact) return;
      const host = gate.host;
      const gesture = ++serial;
      lastGestureEvent = timeStamp;
      active = { pointerId, host, gesture, bounds, time: timeStamp };
      receiveMockMetadata({ host, gesture, phase: "down", sample });
      return;
    }

    if (!active || active.pointerId !== pointerId || timeStamp < active.time) return;
    if (type === "pointercancel") return cancel("pointer-cancel");
    if (type === "pointerleave") return cancel("pointer-left");
    if (type === "lostpointercapture") return cancel("capture-lost");
    const { host, gesture, bounds } = active;
    const released = type === "pointerup";
    const sample = stylusSample(event, bounds, released);
    if (!sample || (released ? (sample.buttons & 1) !== 0 : !sample.contact)) {
      return cancel("invalid-sample");
    }
    active.time = timeStamp;
    lastGestureEvent = timeStamp;
    if (released) active = null;
    receiveMockMetadata({ host, gesture, phase: released ? "up" : "move", sample });
  }

  if (compiled && typeof Pointer === "function") {
    for (const type of pointerEvents) surface.addEventListener(type, handle, options);
    view?.addEventListener("blur", () => cancel("window-blur"), options);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) cancel("document-hidden");
    }, options);
  }

  return {
    reason,
    updateGate(next: StylusGate) {
      if (disposed) return;
      const replaced = gate.connection !== next.connection || gate.host !== next.host;
      const wasBlocked = reason() !== null;
      gate = { ...next, compiled: compiled && next.compiled === true };
      const blocked = reason();
      if (wasBlocked || blocked || replaced) {
        validAfter = Math.max(validAfter, view?.performance.now() ?? 0);
      }
      if (blocked) cancel(blocked);
      else if (replaced) cancel("connection-changed");
    },
    readMetadata: () => records.map((entry) => entry.phase === "cancel"
      ? { ...entry } : { ...entry, sample: { ...entry.sample } }),
    dispose() {
      if (disposed) return;
      disposed = true;
      gate.runtimeEnabled = false;
      listeners.abort();
      cancel("disposed");
    },
  };
}
