export type MockStylusHost = "windows" | "linux";
export type StylusGate = {
  compiled: boolean;
  runtimeEnabled: boolean;
  surfaceApproved: boolean;
  pointerEventsSupported: boolean;
  deviceSupported: boolean;
  device?: object | null;
  connection: object | null;
  host: MockStylusHost | "unsupported";
  policyAllowed: boolean;
  entitled: boolean;
  moduleNegotiated: boolean;
};

export function stylusBlockReason(gate: StylusGate) {
  if (gate.compiled !== true) return "compile-disabled";
  if (gate.runtimeEnabled !== true) return "runtime-disabled";
  if (gate.surfaceApproved !== true) return "surface-unapproved";
  if (gate.pointerEventsSupported !== true || gate.deviceSupported !== true || gate.device === null) {
    return "device-unsupported";
  }
  if (gate.host !== "windows" && gate.host !== "linux") return "host-unsupported";
  if (!gate.connection) return "session-inactive";
  if (gate.policyAllowed !== true) return "policy-withdrawn";
  if (gate.entitled !== true) return "entitlement-withdrawn";
  if (gate.moduleNegotiated !== true) return "module-withdrawn";
  return null;
}

export type StylusBounds = Pick<DOMRectReadOnly, "left" | "top" | "width" | "height">;
export type StylusInput = Pick<PointerEvent,
  "clientX" | "clientY" | "pressure" | "tiltX" | "tiltY" | "buttons">;
export type StylusSample = {
  x: number;
  y: number;
  pressure: number;
  tiltX: number;
  tiltY: number;
  buttons: number;
  contact: boolean;
};

export const stylusContactButtons = 1 | 32;

export function validStylusButtons(buttons: number): boolean {
  return Number.isInteger(buttons) && buttons >= 0 && buttons <= 35
    && (buttons & ~(stylusContactButtons | 2)) === 0
    && (buttons & stylusContactButtons) !== stylusContactButtons;
}

export function stylusSample(
  input: StylusInput, bounds: StylusBounds, released: boolean,
): StylusSample | null {
  const { clientX, clientY, pressure, tiltX, tiltY, buttons } = input;
  const { left, top, width, height } = bounds;
  if (![clientX, clientY, pressure, tiltX, tiltY, left, top, width, height].every(Number.isFinite)
    || width <= 0 || height <= 0 || pressure < 0 || pressure > 1
    || Math.abs(tiltX) > 90 || Math.abs(tiltY) > 90
    || !validStylusButtons(buttons)) return null;

  const x = (clientX - left) / width;
  const y = (clientY - top) / height;
  if (x < 0 || x >= 1 || y < 0 || y >= 1) return null;

  const contact = !released && (buttons & stylusContactButtons) !== 0;
  // A released pointer no longer holds contact buttons even if the event's
  // buttons mask still carries a contact bit on the release edge.
  const normalizedButtons = contact ? buttons : buttons & ~stylusContactButtons;
  return { x, y, pressure: contact ? pressure ** 2 : 0, tiltX, tiltY,
    buttons: normalizedButtons, contact };
}
