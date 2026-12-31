import type {
  PeripheralApproval,
  PeripheralModule,
  PeripheralOccupancy,
} from "./session.ts";

/** Structural session fields used to bind real peripheral state to one live connection. */
export type SessionPeripheralSession = {
  readonly kind?: unknown;
  readonly state?: unknown;
  readonly mode?: unknown;
  readonly closedReason?: unknown;
  readonly sid?: unknown;
  readonly qualityConnection?: unknown;
  readonly transportEpoch?: unknown;
  readonly peripheral?: unknown;
  readonly subscribe?: (listener: () => void) => () => void;
};

export type SessionPeripheralKind = "microphone" | "camera" | "peripheral";

export type SessionPeripheralDeviceState = Readonly<{
  module: PeripheralModule;
  kind: SessionPeripheralKind;
  approval: PeripheralApproval;
  occupancy: PeripheralOccupancy;
  revoked: boolean;
}>;

export type SessionPeripheralSnapshot = Readonly<{
  session: object;
  qualityConnection: number;
  transportEpoch: number;
  devices: readonly SessionPeripheralDeviceState[];
}>;

export type SessionPeripheralProvider = Readonly<{
  getSnapshot(): SessionPeripheralSnapshot | null;
  subscribe(listener: () => void): () => void;
}>;

const MODULES: readonly PeripheralModule[] = ["media.mic", "media.camera", "input.gamepad"];
const APPROVALS: readonly PeripheralApproval[] = [
  "none", "pending", "approved", "denied", "expired", "revoked",
];
const OCCUPANCIES: readonly PeripheralOccupancy[] = ["free", "self", "other"];

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function kindFor(module: PeripheralModule): SessionPeripheralKind {
  if (module === "media.mic") return "microphone";
  if (module === "media.camera") return "camera";
  return "peripheral";
}

function live(session: SessionPeripheralSession): { qualityConnection: number; transportEpoch: number } | null {
  try {
    if (!isObject(session)) return null;
    if (session.kind !== undefined && session.kind !== null && session.kind !== "desktop") return null;
    if (session.state !== "live" || session.closedReason != null) return null;
    if (session.mode !== "desktop") return null;
    if (!isIndex(session.sid) || !isIndex(session.qualityConnection) || !isIndex(session.transportEpoch)) return null;
    return { qualityConnection: session.qualityConnection, transportEpoch: session.transportEpoch };
  } catch {
    return null;
  }
}

/** Normalizes real session peripheral state; any malformed entry fails closed. */
function readDevices(raw: unknown): SessionPeripheralDeviceState[] | null {
  if (!isObject(raw)) return null;
  const devices: SessionPeripheralDeviceState[] = [];
  for (const module of MODULES) {
    if (!Object.prototype.hasOwnProperty.call(raw, module)) continue;
    const value = raw[module];
    if (value === undefined) continue;
    if (!isObject(value) || value.module !== module) return null;
    const approval = value.approval;
    const occupancy = value.occupancy;
    const revoked = value.revoked;
    if (!APPROVALS.includes(approval as PeripheralApproval)) return null;
    if (!OCCUPANCIES.includes(occupancy as PeripheralOccupancy)) return null;
    if (typeof revoked !== "boolean") return null;
    devices.push(Object.freeze({
      module,
      kind: kindFor(module),
      approval: approval as PeripheralApproval,
      occupancy: occupancy as PeripheralOccupancy,
      revoked,
    }));
  }
  return devices.length ? devices : null;
}

/**
 * Adapts the real host-issued peripheral state carried on one connected
 * session into a UI snapshot. Missing, malformed, inactive, or stale
 * connection state yields null (fail closed) rather than synthetic approval.
 */
export function createSessionPeripheralProvider(session: SessionPeripheralSession): SessionPeripheralProvider {
  let cached: {
    session: SessionPeripheralSession;
    qualityConnection: number;
    transportEpoch: number;
    raw: unknown;
    snapshot: SessionPeripheralSnapshot;
  } | null = null;

  function getSnapshot(): SessionPeripheralSnapshot | null {
    try {
      const current = live(session);
      if (!current) return null;
      const raw = session.peripheral;
      if (raw === null || raw === undefined) return null;
      if (cached &&
          cached.session === session &&
          cached.qualityConnection === current.qualityConnection &&
          cached.transportEpoch === current.transportEpoch &&
          cached.raw === raw) {
        return cached.snapshot;
      }
      const devices = readDevices(raw);
      if (!devices) return null;
      const snapshot: SessionPeripheralSnapshot = Object.freeze({
        session: session as unknown as object,
        qualityConnection: current.qualityConnection,
        transportEpoch: current.transportEpoch,
        devices: Object.freeze(devices),
      });
      cached = {
        session,
        qualityConnection: current.qualityConnection,
        transportEpoch: current.transportEpoch,
        raw,
        snapshot,
      };
      return snapshot;
    } catch {
      return null;
    }
  }

  return {
    getSnapshot,
    subscribe(listener: () => void): () => void {
      try {
        if (typeof session.subscribe !== "function") return () => {};
        const off = session.subscribe(listener);
        return typeof off === "function" ? off : () => {};
      } catch {
        return () => {};
      }
    },
  };
}

/** Selects a snapshot only for the exact session and unchanged connection identity. */
export function selectSessionPeripheral(
  session: SessionPeripheralSession | null | undefined,
  snapshot: SessionPeripheralSnapshot | null | undefined,
): (SessionPeripheralSnapshot & { session: SessionPeripheralSession }) | null {
  if (!isObject(session) || !snapshot) return null;
  if (snapshot.session !== session) return null;
  const current = live(session);
  if (!current) return null;
  if (snapshot.qualityConnection !== current.qualityConnection ||
      snapshot.transportEpoch !== current.transportEpoch) return null;
  return snapshot as unknown as SessionPeripheralSnapshot & { session: SessionPeripheralSession };
}
