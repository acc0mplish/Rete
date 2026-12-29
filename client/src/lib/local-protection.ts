export const protections = ["screen", "input"] as const;
export type Protection = typeof protections[number];
export type ProtectionSignal = "confirmed" | "unsupported" | "denied";

/** Synthetic state only. No host APIs or input listeners. */
export function createLocalProtection() {
  let sequence = 0;
  let active: {
    id: number;
    signals: Partial<Record<Protection, ProtectionSignal>>;
    releasing: boolean;
    pressed: boolean;
    occupied: boolean;
  } | undefined;

  return {
    request() {
      if (active) return undefined;
      active = { id: ++sequence, signals: {}, releasing: false, pressed: false, occupied: false };
      return active.id;
    },
    signal(id: number, protection: Protection, signal: ProtectionSignal) {
      if (!active || active.id !== id || active.signals[protection]) return false;
      active.signals[protection] = signal;
      if (protection === "input" && signal === "confirmed") active.occupied = true;
      return true;
    },
    simulateSensitiveAction(id: number) {
      if (!active || active.id !== id || active.releasing ||
          !protections.every((kind) => active?.signals[kind] === "confirmed")) return false;
      active.pressed = true;
      return true;
    },
    release(id: number) {
      if (active?.id === id) active.releasing = true;
    },
    acknowledgeRelease(id: number) {
      if (!active || active.id !== id || !active.releasing) return false;
      active = undefined;
      return true;
    },
    getResources() {
      return { pressed: active?.pressed ?? false, occupied: active?.occupied ?? false };
    },
  };
}

export type LocalProtection = ReturnType<typeof createLocalProtection>;
