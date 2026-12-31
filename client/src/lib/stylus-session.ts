import { stylusBlockReason, stylusContactButtons, stylusSample } from "./stylus.ts";
import type { MockStylusHost, StylusBounds, StylusGate, StylusSample } from "./stylus.ts";
import type { StylusControllerEndpoint, StylusSender } from "./stylus-channel.ts";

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

// Button 2 is the pen barrel; releasing it while contact remains is a move,
// not the end of the stroke. Some hosts also report a contact lift as a move
// carrying only non-contact buttons with the tip (0) or eraser (5) released.
// Pointer Events specifies button -1 for every pointermove, so a contactless
// move with no button change is also a lift and must end the stroke as "up"
// rather than falling through to invalid-sample cancellation.
function endsContact(event: PointerEvent): boolean {
  if (event.type === "pointercancel") return true;
  const contact = (event.buttons & stylusContactButtons) !== 0;
  if (event.type === "pointerup") return !contact || event.button !== 2;
  return event.type === "pointermove" && !contact
    && (event.button === -1 || event.button === 0 || event.button === 5);
}

// Lifting the tip or eraser can leave the barrel (2) pressed. The pointer is
// physically released only when no button remains after a contact lift is
// normalized, or on pointercancel.
function releasesPointer(event: PointerEvent): boolean {
  if (event.type === "pointercancel") return true;
  const buttons = endsContact(event)
    ? event.buttons & ~stylusContactButtons
    : event.buttons;
  return buttons === 0;
}

export function attachStylusSurface(
  surface: HTMLElement, initialGate: StylusGate, endpoint?: StylusControllerEndpoint,
) {
  const document = surface.ownerDocument;
  const view = document.defaultView;
  const Pointer = view?.PointerEvent;
  const compiled = initialGate.compiled === true;
  const listeners = new AbortController();
  const options = { passive: true, signal: listeners.signal };
  const penOptions = { capture: true, signal: listeners.signal };
  const seen = new WeakSet<PointerEvent>();
  const claimed = new WeakSet<PointerEvent>();
  const records: StylusMetadata[] = [];
  let gate = { ...initialGate };
  let active: Gesture | null = null;
  let serial = 0;
  let disposed = false;
  let lastGestureEvent = -Infinity;
  let validAfter = -Infinity;
  // Keep the pointer claimed through its physical release edge.
  let held: Pick<Gesture, "pointerId" | "time"> | null = null;
  let send: StylusSender | null = null;

  function reason() {
    return stylusBlockReason({
      ...gate, device: endpoint ? gate.device ?? null : gate.device,
      surfaceApproved: gate.surfaceApproved === true && surface.isConnected,
      pointerEventsSupported: gate.pointerEventsSupported === true && typeof Pointer === "function",
    });
  }

  function bind() {
    if (!endpoint) return;
    const { connection, device, host } = gate;
    send = endpoint.bind(!reason() && connection && device && host !== "unsupported"
      ? { connection, device, host } : null);
  }

  function publish(entry: StylusMetadata) {
    if (endpoint) return send?.(entry);
    if (records.length === 256) records.shift();
    records.push(entry);
  }

  function cancel(reason: CancelReason, hold = true) {
    if (!active) return;
    const { host, gesture } = active;
    lastGestureEvent = Math.max(active.time, view?.performance.now() ?? active.time);
    if (endpoint && hold) held = active;
    active = null;
    publish({ host, gesture, phase: "cancel", reason });
  }

  function consume(event: PointerEvent) {
    if (!endpoint) return;
    claimed.add(event);
    event.preventDefault();
    event.stopImmediatePropagation();
  }

  function consumeHeld(event: PointerEvent): boolean {
    if (!held || event.pointerId !== held.pointerId) return false;
    consume(event);
    if (Number.isFinite(event.timeStamp) && event.timeStamp >= held.time) {
      held.time = event.timeStamp;
      if (releasesPointer(event)) {
        held = null;
        validAfter = Math.max(validAfter, event.timeStamp);
        if (disposed) listeners.abort();
      }
    }
    return true;
  }

  function handle(event: PointerEvent) {
    if (!Pointer || !(event instanceof Pointer) || event.isTrusted
      || event.target !== surface || event.pointerType !== "pen") return;
    if (seen.has(event)) {
      if (claimed.has(event)) consume(event);
      return;
    }
    seen.add(event);

    if (consumeHeld(event) || disposed) return;
    const { type, pointerId, timeStamp } = event;
    if (!Number.isSafeInteger(pointerId) || pointerId < 0 || !Number.isFinite(timeStamp)) return;
    if (active?.pointerId === pointerId) consume(event);
    const blocked = reason();
    if (blocked) {
      cancel(blocked);
      consumeHeld(event);
      if (send) bind();
      return;
    }
    // A queued event can share a rounded timestamp with the gate transition.
    if (timeStamp <= validAfter) return;
    if (type === "pointerdown") {
      if (active || held || timeStamp < lastGestureEvent || gate.host === "unsupported") return;
      if (event.button !== 0 && event.button !== 5) return;
      const bounds = surface.getBoundingClientRect();
      const sample = stylusSample(event, bounds, false);
      if (!sample?.contact || (event.button === 5) !== Boolean(sample.buttons & 32)) return;
      if (endpoint && !send) bind();
      consume(event);
      const host = gate.host;
      const gesture = ++serial;
      lastGestureEvent = timeStamp;
      active = { pointerId, host, gesture, bounds, time: timeStamp };
      publish({ host, gesture, phase: "down", sample });
      return;
    }

    if (!active || active.pointerId !== pointerId || timeStamp < active.time) return;
    active.time = timeStamp;
    if (type === "pointercancel") return cancel("pointer-cancel", false);
    if (type === "pointerleave") return cancel("pointer-left", !releasesPointer(event));
    if (type === "lostpointercapture") {
      return cancel("capture-lost", !releasesPointer(event));
    }
    const { host, gesture, bounds } = active;
    const released = endsContact(event);
    const sample = stylusSample(event, bounds, released);
    if (!sample || (released ? (sample.buttons & stylusContactButtons) !== 0 : !sample.contact)) {
      return cancel("invalid-sample", !releasesPointer(event));
    }
    lastGestureEvent = timeStamp;
    if (released) {
      if (endpoint && !releasesPointer(event)) held = active;
      active = null;
    }
    publish({ host, gesture, phase: released ? "up" : "move", sample });
  }

  if (compiled && typeof Pointer === "function") {
    bind();
    for (const type of pointerEvents) surface.addEventListener(type, handle, endpoint ? penOptions : options);
    if (endpoint) {
      const outside = (event: Event) => {
        if (!(event instanceof Pointer) || event.isTrusted || event.pointerType !== "pen"
          || event.target === surface || !Number.isFinite(event.timeStamp)) return;
        const pointer = active ?? held;
        if (pointer?.pointerId !== event.pointerId) return;
        consume(event);
        if (seen.has(event)) return;
        seen.add(event);
        if (active && event.timeStamp >= active.time) {
          active.time = event.timeStamp;
          if (endsContact(event)) {
            cancel(event.type === "pointercancel" ? "pointer-cancel" : "pointer-left",
              !releasesPointer(event));
          }
        }
        consumeHeld(event);
      };
      for (const type of pointerEvents) document.addEventListener(type, outside, penOptions);
    }
    view?.addEventListener("blur", () => cancel("window-blur"), options);
    document.addEventListener("visibilitychange", () => {
      if (document.hidden) cancel("document-hidden");
    }, options);
  }

  return {
    reason,
    updateGate(next: StylusGate) {
      if (disposed) return;
      const replaced = gate.connection !== next.connection || gate.host !== next.host
        || gate.device !== next.device;
      const wasBlocked = reason() !== null;
      gate = { ...next, compiled: compiled && next.compiled === true };
      const blocked = reason();
      if (wasBlocked || blocked || replaced) {
        validAfter = Math.max(validAfter, view?.performance.now() ?? 0);
      }
      if (blocked) cancel(blocked);
      else if (replaced) cancel("connection-changed");
      if (wasBlocked || blocked || replaced) bind();
    },
    readMetadata: () => records.map((entry) => entry.phase === "cancel"
      ? { ...entry } : { ...entry, sample: { ...entry.sample } }),
    dispose() {
      if (disposed) return;
      disposed = true;
      gate.runtimeEnabled = false;
      cancel("disposed");
      bind();
      if (!held) listeners.abort();
    },
  };
}
