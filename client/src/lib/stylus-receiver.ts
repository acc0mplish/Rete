import { stylusContactButtons, validStylusButtons } from "./stylus.ts";
import { stylusCursor } from "./stylus-cursor.ts";
import type { StylusCursor } from "./stylus-cursor.ts";
import type { MockStylusHost, StylusSample } from "./stylus.ts";
import type { StylusMetadata } from "./stylus-session.ts";
import { stylusApplicationInput } from "./stylus-application.ts";
import type { StylusApplicationListener } from "./stylus-application.ts";

export type StylusScope = {
  readonly target: object;
  readonly device: object;
  readonly connection: object;
  readonly host: MockStylusHost;
};

// Each binding object is a connection generation, even when its fields repeat.
export type StylusBinding = Readonly<StylusScope>;
export type StylusHostState = {
  revision: number;
  activeGesture: number | null;
  cursor: StylusCursor | null;
  last: StylusMetadata | null;
};

function validSample(sample: StylusSample, contact: boolean): boolean {
  const { x, y, pressure, tiltX, tiltY, buttons } = sample;
  return [x, y, pressure, tiltX, tiltY].every(Number.isFinite)
    && x >= 0 && x < 1 && y >= 0 && y < 1
    && pressure >= 0 && pressure <= 1 && Math.abs(tiltX) <= 90 && Math.abs(tiltY) <= 90
    && validStylusButtons(buttons) && sample.contact === contact
    && ((buttons & stylusContactButtons) !== 0) === contact
    && (contact || pressure === 0);
}

function copyFrame(frame: StylusMetadata): StylusMetadata {
  return frame.phase === "cancel"
    ? { host: frame.host, gesture: frame.gesture, phase: "cancel", reason: frame.reason }
    : { ...frame, sample: { ...frame.sample } };
}

export function createStylusReceiver(target: object, listener?: StylusApplicationListener) {
  let binding: StylusBinding | null = null;
  let highestGesture = 0;
  let activeGesture: number | null = null;
  let cursor: StylusCursor | null = null;
  let last: StylusMetadata | null = null;
  let revision = 0;

  function notify(frame: StylusMetadata, tool: StylusCursor["tool"] | null) {
    if (!listener) return;
    try {
      listener(stylusApplicationInput(frame, tool));
    } catch {
      // A drawing app failure cannot undo admission or interrupt revocation.
    }
  }

  return {
    bind(next: StylusBinding | null) {
      if (next && next.target !== target) return false;
      if (binding === next) return true;
      const closing = binding && activeGesture !== null ? {
        host: binding.host, gesture: activeGesture, phase: "cancel" as const,
        reason: next ? "connection-changed" as const : "session-inactive" as const,
      } : null;
      binding = next;
      highestGesture = 0;
      if (last && last.phase !== "cancel") {
        activeGesture = null;
        cursor = null;
        last = null;
        revision++;
      }
      if (closing) notify(closing, null);
      return true;
    },
    receive(source: StylusBinding, frame: StylusMetadata): boolean {
      if (source !== binding || source.host !== frame.host
        || !Number.isSafeInteger(frame.gesture) || frame.gesture <= 0) return false;
      if (frame.phase === "down") {
        if (activeGesture !== null || frame.gesture <= highestGesture) return false;
      } else if ((frame.phase !== "move" && frame.phase !== "up" && frame.phase !== "cancel")
        || activeGesture !== frame.gesture) return false;

      const contact = frame.phase === "down" || frame.phase === "move";
      if (frame.phase !== "cancel" && !validSample(frame.sample, contact)) return false;
      if (frame.phase === "down") highestGesture = frame.gesture;
      const lastContactTool = cursor?.tool ?? null;
      activeGesture = contact ? frame.gesture : null;
      cursor = frame.phase !== "cancel" && contact ? stylusCursor(frame.sample) : null;
      last = copyFrame(frame);
      revision++;
      notify(last, lastContactTool);
      return true;
    },
    read(): StylusHostState {
      return {
        revision, activeGesture, cursor: cursor && { ...cursor },
        last: last && copyFrame(last),
      };
    },
  };
}
