import type { SessionPowerOwner } from "./session-power-owner.ts";
import type { SessionPrintBinding } from "./session-print-session.ts";
import type { SessionOcrBinding } from "../components/ScreenOcrSession.ts";
import type { LiveSurfaceSnapshot } from "./live-surface.ts";

/** Structural session fields required to validate services for an active session. */
export type SessionServicesSession = Readonly<{
  kind?: unknown;
  state?: unknown;
  mode?: unknown;
  viewOnly?: unknown;
  viewOnlyPending?: unknown;
  viewOnlyLocked?: unknown;
  qualityConnection?: unknown;
  transportEpoch?: unknown;
}>;

/** Snapshot supplied in-process for one exact session object and captured connection. */
export type SessionServicesSnapshot = Readonly<{
  session: SessionServicesSession;
  qualityConnection: unknown;
  transportEpoch: unknown;
  ocr?: SessionOcrBinding;
  print?: SessionPrintBinding;
  powerOwner?: SessionPowerOwner;
  surface?: LiveSurfaceSnapshot;
}>;

export type SessionServices = SessionServicesSnapshot;

/** Host-supplied store. Identity and subscriptions must be stable until the snapshot changes. */
export type SessionServicesProvider = Readonly<{
  getSnapshot(): SessionServicesSnapshot | null;
  subscribe(listener: () => void): () => void;
}>;

/**
 * Select services only for the exact active session and its unchanged, non-null
 * connection/transport, while the session is a normal, live desktop session.
 */
export function selectSessionServices<S extends SessionServicesSession>(
  current: S | null | undefined,
  snapshot: SessionServicesSnapshot | null | undefined,
): (SessionServices & { session: S }) | null {
  if (!current || !snapshot) return null;
  if (snapshot.session !== current) return null;
  if (current.kind !== undefined && current.kind !== null && current.kind !== "desktop") return null;
  if (current.state !== "live") return null;
  if (current.mode !== "desktop") return null;
  if (current.viewOnly || current.viewOnlyPending || current.viewOnlyLocked) return null;
  const { qualityConnection, transportEpoch } = snapshot;
  if (qualityConnection == null || transportEpoch == null) return null;
  if (current.qualityConnection !== qualityConnection || current.transportEpoch !== transportEpoch) return null;
  return snapshot as SessionServices & { session: S };
}

const SERVICE_KEYS = ["powerOwner", "surface", "ocr", "print"] as const;
type ServiceKey = (typeof SERVICE_KEYS)[number];
type ClaimedServices = { -readonly [K in ServiceKey]?: SessionServicesSnapshot[K] };
type Base = { session: SessionServicesSession; qualityConnection: unknown; transportEpoch: unknown };

function setClaimedService<K extends ServiceKey>(
  services: ClaimedServices,
  key: K,
  value: SessionServicesSnapshot[K],
): void {
  services[key] = value;
}

const INVALID = Symbol("invalid");
type Reading = SessionServicesSnapshot | null | typeof INVALID;

function readProvider(provider: SessionServicesProvider | null | undefined): Reading {
  try {
    if (!provider || typeof provider.getSnapshot !== "function") return INVALID;
    const value = provider.getSnapshot();
    if (value === null) return null;
    if (typeof value !== "object") return INVALID;
    // Reuse the canonical selector to reject inactive or stale sessions.
    if (!selectSessionServices(value.session, value)) return INVALID;
    return value;
  } catch {
    return INVALID;
  }
}

function sameBase(a: Base, b: Base): boolean {
  return (
    a.session === b.session &&
    a.qualityConnection === b.qualityConnection &&
    a.transportEpoch === b.transportEpoch
  );
}

function sameServices(a: ClaimedServices, b: ClaimedServices): boolean {
  for (const key of SERVICE_KEYS) if (a[key] !== b[key]) return false;
  return true;
}

/**
 * Combine independent providers for one session. All present snapshots must
 * describe the same session/connection/epoch and each service slot may be
 * owned by at most one provider. Any conflict, stale selection or exception
 * fails closed to null. Snapshot identity stays stable while inputs are stable.
 */
export function composeSessionServices(...providers: SessionServicesProvider[]): SessionServicesProvider {
  const list = providers.slice();
  let cachedInputs: Reading[] | null = null;
  let cachedOutput: SessionServicesSnapshot | null = null;
  let cachedBase: Base | null = null;
  let cachedServices: ClaimedServices = {};
  const listeners = new Set<() => void>();
  let stops: (() => void)[] = [];
  let attached = false;
  let failed = false;

  function clearCache() {
    cachedInputs = null;
  }

  function recompute(): SessionServicesSnapshot | null {
    const inputs: Reading[] = [];
    let base: Base | null = null;
    const services: ClaimedServices = {};
    for (const provider of list) {
      const reading = readProvider(provider);
      inputs.push(reading);
      if (reading === INVALID) {
        cachedInputs = null;
        cachedOutput = null;
        cachedBase = null;
        cachedServices = {};
        return null;
      }
      if (reading === null) continue;
      const nextBase: Base = {
        session: reading.session,
        qualityConnection: reading.qualityConnection,
        transportEpoch: reading.transportEpoch,
      };
      if (base === null) base = nextBase;
      else if (!sameBase(base, nextBase)) {
        cachedInputs = null;
        cachedOutput = null;
        cachedBase = null;
        cachedServices = {};
        return null;
      }
      for (const key of SERVICE_KEYS) {
        const value = reading[key];
        if (value === undefined || value === null) continue;
        if (services[key] !== undefined) {
          cachedInputs = null;
          cachedOutput = null;
          cachedBase = null;
          cachedServices = {};
          return null;
        }
        setClaimedService(services, key, value);
      }
    }
    if (
      cachedInputs !== null &&
      cachedInputs.length === inputs.length &&
      cachedInputs.every((prev, i) => prev === inputs[i])
    ) {
      return cachedOutput;
    }
    if (base === null) {
      cachedInputs = inputs;
      cachedOutput = null;
      cachedBase = null;
      cachedServices = {};
      return null;
    }
    if (
      cachedOutput !== null &&
      cachedBase !== null &&
      sameBase(cachedBase, base) &&
      sameServices(cachedServices, services)
    ) {
      cachedInputs = inputs;
      return cachedOutput;
    }
    const output: SessionServicesSnapshot = {
      session: base.session,
      qualityConnection: base.qualityConnection,
      transportEpoch: base.transportEpoch,
      ...services,
    };
    cachedInputs = inputs;
    cachedOutput = output;
    cachedBase = base;
    cachedServices = services;
    return output;
  }

  function notify() {
    clearCache();
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A bad listener must not break invalidation for others.
      }
    }
  }

  function detach() {
    attached = false;
    failed = false;
    const pending = stops;
    stops = [];
    for (const stop of pending) {
      try {
        stop();
      } catch {
        // Keep releasing the remaining providers.
      }
    }
  }

  function attach() {
    if (attached) return;
    attached = true;
    failed = false;
    const next: (() => void)[] = [];
    for (const provider of list) {
      if (!provider || typeof provider.subscribe !== "function") continue;
      let live = true;
      let stop: (() => void) | undefined;
      try {
        stop = provider.subscribe(() => {
          if (live) notify();
        });
      } catch {
        failed = true;
        clearCache();
        continue;
      }
      next.push(() => {
        live = false;
        if (typeof stop === "function") stop();
      });
    }
    stops = next;
  }

  return {
    getSnapshot(): SessionServicesSnapshot | null {
      if (failed) return null;
      try {
        return recompute();
      } catch {
        clearCache();
        cachedOutput = null;
        cachedBase = null;
        cachedServices = {};
        return null;
      }
    },
    subscribe(listener: () => void): () => void {
      listeners.add(listener);
      clearCache();
      attach();
      return () => {
        listeners.delete(listener);
        if (listeners.size === 0) detach();
      };
    },
  };
}
