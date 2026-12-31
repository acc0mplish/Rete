import type { RemoteSession } from "./session.ts";
import { selectSessionServices, type SessionServicesProvider, type SessionServicesSnapshot } from "./session-services.ts";
import type { SessionFileDropBinding, SessionFileDropGrant } from "./session-file-drop.ts";

export type SessionProviderRegistrationOptions = Readonly<{
  services?: SessionServicesProvider;
  fileDrop?: SessionFileDropBinding;
  dispose?: () => void;
}>;

export type SessionProviderRegistry = Readonly<{
  services: SessionServicesProvider;
  fileDrop: SessionFileDropBinding;
  register: (session: RemoteSession, options: SessionProviderRegistrationOptions) => () => void;
  dispose: () => void;
}>;

type RegistryStore = Pick<typeof import("./store.ts").store, "get" | "subscribe">;
type RegistryState = ReturnType<RegistryStore["get"]>;
type Source = { subscribe: (listener: () => void) => () => void };

type Entry = {
  session: RemoteSession;
  id: string;
  sid: RemoteSession["sid"];
  transportEpoch: unknown;
  qualityConnection: unknown;
  services?: SessionServicesProvider;
  fileDrop?: SessionFileDropBinding;
  dispose?: () => void;
  stops: Array<() => void>;
  done: boolean;
};

const desktopKind = (s: { kind?: unknown }): boolean =>
  s.kind === undefined || s.kind === null || s.kind === "desktop";

const registerable = (s: RemoteSession | null | undefined): s is RemoteSession =>
  !!s && typeof s === "object" && desktopKind(s) && s.state === "live" && !s.closedReason;

function healthy(entry: Entry): boolean {
  const s = entry.session;
  return desktopKind(s) && s.id === entry.id && s.sid === entry.sid && !s.closedReason && s.state === "live" &&
    s.qualityConnection === entry.qualityConnection && s.transportEpoch === entry.transportEpoch;
}

function safe(run: () => void): void {
  try { run(); } catch { /* Keep releasing and notifying. */ }
}

function attempt<T>(run: () => T, fallback: T): T {
  try { return run(); } catch { return fallback; }
}

export function createSessionProviderRegistry(store: RegistryStore): SessionProviderRegistry {
  const entries = new Map<RemoteSession, Entry>();
  const serviceListeners = new Set<() => void>();
  const dropListeners = new Set<() => void>();
  let serviceSnapshot: SessionServicesSnapshot | null = null;
  let dropGrant: SessionFileDropGrant | undefined;
  let disposed = false;
  let stopStore: (() => void) | undefined;

  function notify(listeners: Set<() => void>): void {
    for (const listener of [...listeners]) if (listeners.has(listener)) safe(listener);
  }

  function finalize(entry: Entry): boolean {
    if (entry.done) return false;
    entry.done = true;
    if (entries.get(entry.session) === entry) entries.delete(entry.session);
    for (const stop of entry.stops.splice(0)) safe(stop);
    const onDispose = entry.dispose;
    entry.dispose = undefined;
    entry.services = undefined;
    entry.fileDrop = undefined;
    if (onDispose) safe(onDispose);
    return true;
  }

  function activeSession(): RemoteSession | null {
    let state: RegistryState;
    try { state = store.get(); } catch { return null; }
    if (!state || state.consoleHidden || !Array.isArray(state.sessions)) return null;
    const session = state.sessions.find((candidate) => candidate.id === state.view);
    if (!session || !desktopKind(session)) return null;
    const parked = state.parkedTabs;
    if (Array.isArray(parked) && parked.some((candidate) => candidate === session)) return null;
    return session as RemoteSession;
  }

  function readServices(entry: Entry): SessionServicesSnapshot | null {
    const provider = entry.services;
    if (!provider || typeof provider.getSnapshot !== "function") return null;
    const snapshot = attempt(() => provider.getSnapshot(), null);
    if (!snapshot || typeof snapshot !== "object" || snapshot.session !== entry.session) return null;
    if (snapshot.qualityConnection !== entry.qualityConnection ||
        snapshot.transportEpoch !== entry.transportEpoch) return null;
    return selectSessionServices(entry.session, snapshot) ? snapshot : null;
  }

  function readFileDrop(entry: Entry): SessionFileDropGrant | undefined {
    const binding = entry.fileDrop;
    const s = entry.session;
    if (!binding || typeof binding.getSnapshot !== "function") return undefined;
    if (s.state !== "live" || s.closedReason || s.viewOnly || s.viewOnlyPending || s.viewOnlyLocked !== false) {
      return undefined;
    }
    const grant = attempt(() => binding.getSnapshot(), undefined);
    if (!grant || typeof grant !== "object" || !grant.access || typeof grant.access !== "object") return undefined;
    if (grant.session !== s || !Number.isSafeInteger(grant.epoch)) return undefined;
    if (grant.epoch !== s.qualityConnection || grant.epoch !== entry.qualityConnection) return undefined;
    if (grant.transportEpoch !== s.transportEpoch || grant.transportEpoch !== entry.transportEpoch) {
      return undefined;
    }
    return grant;
  }

  function retired(entry: Entry): boolean {
    try {
      return !store.get().sessions.includes(entry.session);
    } catch {
      return false;
    }
  }

  function refresh(): void {
    if (disposed) return;
    for (const entry of [...entries.values()]) {
      if (!entry.done && (!healthy(entry) || retired(entry))) finalize(entry);
    }
    if (disposed) return;
    const active = activeSession();
    const candidate = active ? entries.get(active) : undefined;
    const entry = candidate && !candidate.done && healthy(candidate) ? candidate : undefined;
    const nextServices = entry ? readServices(entry) : null;
    const nextDrop = entry ? readFileDrop(entry) : undefined;
    const changedServices = nextServices !== serviceSnapshot;
    const changedDrop = nextDrop !== dropGrant;
    serviceSnapshot = nextServices;
    dropGrant = nextDrop;
    if (changedServices) notify(serviceListeners);
    if (changedDrop) notify(dropListeners);
  }

  function reject(options: SessionProviderRegistrationOptions): () => void {
    const onDispose = options?.dispose;
    if (onDispose) safe(onDispose);
    return () => {};
  }

  function register(session: RemoteSession, options: SessionProviderRegistrationOptions = {}): () => void {
    if (disposed || !session || typeof session !== "object") return reject(options);
    const previous = entries.get(session);
    if (previous) finalize(previous);
    if (disposed || entries.has(session)) return reject(options);
    if (!registerable(session)) {
      refresh();
      return reject(options);
    }
    const entry: Entry = {
      session, id: session.id, sid: session.sid, transportEpoch: session.transportEpoch,
      qualityConnection: session.qualityConnection, services: options.services,
      fileDrop: options.fileDrop, dispose: options.dispose, stops: [], done: false,
    };
    entries.set(session, entry);
    const listen = (source: Source): boolean => {
      let stop: (() => void) | undefined;
      try {
        const result = source.subscribe(() => { if (!entry.done && !disposed) refresh(); });
        if (typeof result === "function") stop = result;
      } catch {
        return false;
      }
      if (!stop) return false;
      if (entry.done) {
        safe(stop);
        return false;
      }
      entry.stops.push(stop);
      return true;
    };
    let ready = true;
    if (typeof session.subscribe === "function" && !listen(session)) ready = false;
    if (entry.services && typeof entry.services.subscribe === "function" && !listen(entry.services)) {
      ready = false;
    }
    if (entry.fileDrop && typeof entry.fileDrop.subscribe === "function" && !listen(entry.fileDrop)) {
      ready = false;
    }
    if (!ready) {
      finalize(entry);
      return () => {};
    }
    refresh();
    return () => {
      if (entry.done) return;
      finalize(entry);
      if (!disposed) refresh();
    };
  }

  function dispose(): void {
    if (disposed) return;
    disposed = true;
    const releaseStore = stopStore;
    stopStore = undefined;
    if (releaseStore) safe(releaseStore);
    for (const entry of [...entries.values()]) finalize(entry);
    entries.clear();
    const changedServices = serviceSnapshot !== null;
    const changedDrop = dropGrant !== undefined;
    serviceSnapshot = null;
    dropGrant = undefined;
    if (changedServices) notify(serviceListeners);
    if (changedDrop) notify(dropListeners);
    serviceListeners.clear();
    dropListeners.clear();
  }

  const services: SessionServicesProvider = {
    getSnapshot: () => serviceSnapshot,
    subscribe(listener: () => void): () => void {
      if (disposed) return () => {};
      serviceListeners.add(listener);
      return () => { serviceListeners.delete(listener); };
    },
  };

  const fileDrop: SessionFileDropBinding = {
    getSnapshot: () => dropGrant,
    subscribe(listener: () => void): () => void {
      if (disposed) return () => {};
      dropListeners.add(listener);
      return () => { dropListeners.delete(listener); };
    },
  };

  try {
    const result = store.subscribe(() => { if (!disposed) refresh(); });
    if (typeof result === "function") stopStore = result;
  } catch { /* Registration still fails closed without store notifications. */ }

  return { services, fileDrop, register, dispose };
}
