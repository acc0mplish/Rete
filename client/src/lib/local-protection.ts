export const protections = ["screen", "input"] as const;
export type Protection = typeof protections[number];
export const releaseResources = ["pressed", "occupied"] as const;
export type ReleaseResource = typeof releaseResources[number];
export type ProtectionSignal = "confirmed" | "unsupported" | "denied";

let sequence = 0;

/** Synthetic state only. No host APIs or input listeners. */
export function createLocalProtection() {
  let active: {
    id: number;
    signals: Partial<Record<Protection, ProtectionSignal>>;
    releasing: boolean;
    acknowledged: Set<ReleaseResource>;
    pressed: boolean;
    occupied: boolean;
  } | undefined;

  return {
    request() {
      if (active) return undefined;
      active = { id: ++sequence, signals: {}, releasing: false, acknowledged: new Set(), pressed: false, occupied: false };
      return active.id;
    },
    signal(id: number, protection: Protection, signal: ProtectionSignal) {
      if (!active || active.id !== id || !protections.includes(protection)) return false;
      const previous = active.signals[protection];
      if (previous && (active.releasing || previous !== "confirmed" || signal === "confirmed")) return false;
      if (protection === "input" && active.acknowledged.has("occupied")) return false;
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
    acknowledgeRelease(id: number, resource?: ReleaseResource) {
      if (!active || active.id !== id || !active.releasing || resource === undefined ||
          !releaseResources.includes(resource) || active.acknowledged.has(resource)) return false;
      active[resource] = false;
      active.acknowledged.add(resource);
      if (releaseResources.every((kind) => active?.acknowledged.has(kind))) active = undefined;
      return true;
    },
    getResources() {
      return { pressed: active?.pressed ?? false, occupied: active?.occupied ?? false };
    },
  };
}

export type LocalProtection = ReturnType<typeof createLocalProtection>;
