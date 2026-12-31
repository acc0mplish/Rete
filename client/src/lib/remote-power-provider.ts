import { bindSessionPower } from "./session-power-binding.ts";
import { createSessionPowerOwner } from "./session-power-owner.ts";
import {
  authorizedPowerContext, samePowerScope,
  type SessionPowerAuthorityState, type SessionPowerScope,
} from "./session-power-policy.ts";
import type { SessionPowerAuthority, SessionPowerTransport } from "./session-power-adapter.ts";
import {
  selectSessionServices, type SessionServicesProvider, type SessionServicesSession,
  type SessionServicesSnapshot,
} from "./session-services.ts";

/** Explicit trusted host decision for one exact session connection. */
export type RemotePowerConsent = Readonly<{ granted: boolean; scope: SessionPowerScope }>;

/** Optional live consent source; a static record is accepted through the same read path. */
export type RemotePowerConsentSource = Readonly<{
  read(): RemotePowerConsent | null;
  subscribe(listener: () => void): () => void;
}>;

export type RemotePowerSession = SessionServicesSession & Readonly<{
  id: string;
  subscribe?(listener: () => void): () => void;
}>;

export type RemotePowerProviderOptions = Readonly<{
  session: RemotePowerSession;
  qualityConnection: unknown;
  transportEpoch: unknown;
  /** Trusted host consent. Absent, ungranted or mismatched consent removes the binding. */
  consent: RemotePowerConsent | RemotePowerConsentSource | null;
  /** Remote host authority state and events. Local battery is never consulted. */
  remote: SessionPowerAuthority;
  transport: SessionPowerTransport;
  services?: Omit<SessionServicesSnapshot, "session" | "qualityConnection" | "transportEpoch" | "powerOwner">;
}>;

export type RemoteSessionPowerProvider = SessionServicesProvider & Readonly<{
  /** End the binding and release any held lease, including without a mounted view. */
  stop(): Promise<boolean>;
  retryRelease(): Promise<boolean>;
}>;

function isScope(value: unknown): value is SessionPowerScope {
  if (!value || typeof value !== "object") return false;
  const scope = value as Partial<SessionPowerScope>;
  return typeof scope.ownerId === "string" && scope.ownerId.trim() !== ""
    && typeof scope.sessionId === "string" && scope.sessionId.trim() !== ""
    && typeof scope.deviceId === "string" && scope.deviceId.trim() !== ""
    && typeof scope.connectionEpoch === "number"
    && Number.isSafeInteger(scope.connectionEpoch) && scope.connectionEpoch >= 0;
}

function consentSource(value: RemotePowerProviderOptions["consent"]): RemotePowerConsentSource {
  if (value && typeof value === "object"
    && typeof (value as RemotePowerConsentSource).read === "function"
    && typeof (value as RemotePowerConsentSource).subscribe === "function") {
    return value as RemotePowerConsentSource;
  }
  const fixed = value as RemotePowerConsent | null;
  return {
    read: () => fixed,
    subscribe: () => () => {},
  };
}

function release(cleanup: (() => void) | undefined) {
  try {
    cleanup?.();
  } catch {
    // A retained subscription is inert once the provider is stopped.
  }
}

export function createRemotePowerProvider(options: RemotePowerProviderOptions): RemoteSessionPowerProvider {
  const { session, qualityConnection, transportEpoch, remote, transport } = options;
  const services = Object.freeze({ ...(options.services ?? {}) });
  const owner = createSessionPowerOwner();
  const consent = consentSource(options.consent);
  const listeners = new Set<() => void>();
  const base = Object.freeze({
    ...services, session, qualityConnection, transportEpoch,
  }) as SessionServicesSnapshot;

  let stopped = false;
  let terminal = false;
  let snapshot: SessionServicesSnapshot | null = null;
  let expected: SessionPowerScope | null = null;
  let currentKey: SessionPowerScope | null = null;
  let stopPromise: Promise<boolean> | null = null;

  function selectable() {
    return !stopped && !terminal && selectSessionServices(session, base) !== null;
  }

  function readConsent(): RemotePowerConsent | null {
    try {
      return consent.read() ?? null;
    } catch {
      return null;
    }
  }

  function desiredScope(): SessionPowerScope | null {
    if (!selectable()) return null;
    const state = readConsent();
    if (!state || state.granted !== true || !isScope(state.scope)) return null;
    const scope = state.scope;
    if (scope.sessionId !== session.id || scope.connectionEpoch !== transportEpoch) return null;
    return Object.freeze({
      ownerId: scope.ownerId, sessionId: scope.sessionId, deviceId: scope.deviceId,
      connectionEpoch: scope.connectionEpoch,
    });
  }

  function readRemote(scope: SessionPowerScope): SessionPowerAuthorityState | null {
    let state: SessionPowerAuthorityState | null;
    try {
      state = remote.read();
    } catch {
      return null;
    }
    const context = authorizedPowerContext(state);
    return context && samePowerScope(context.scope, scope) ? state : null;
  }

  function readAuthority(): SessionPowerAuthorityState | null {
    if (stopped || !selectable()) return null;
    const scope = expected;
    if (!scope) return null;
    const state = readConsent();
    if (!state || state.granted !== true || !isScope(state.scope)
      || !samePowerScope(state.scope, scope)) return null;
    return readRemote(scope);
  }

  const authority: SessionPowerAuthority = {
    read: readAuthority,
    subscribe(listener) {
      if (stopped) return () => {};
      try {
        return remote.subscribe(listener);
      } catch {
        return () => {};
      }
    },
  };

  function rebuild() {
    let next: SessionServicesSnapshot | null = null;
    if (selectable()) {
      const bound = owner.getSnapshot()?.controllerFor(session) !== undefined;
      next = bound ? Object.freeze({ ...base, powerOwner: owner }) : base;
    }
    if (next === snapshot) return;
    if (next && snapshot && next.powerOwner === snapshot.powerOwner) return;
    snapshot = next;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch {
        // A consumer cannot interrupt lease cleanup.
      }
    }
  }

  function reconcile(): Promise<boolean> {
    if (stopped) return Promise.resolve(false);
    if ((session as { state?: unknown }).state === "closed") terminal = true;
    rebuild();
    if (terminal) {
      expected = null;
      currentKey = null;
      return owner.getSnapshot() ? owner.replace(null) : Promise.resolve(true);
    }
    const scope = desiredScope();
    if (!scope || !readRemote(scope)) {
      expected = null;
      currentKey = null;
      return owner.getSnapshot() ? owner.replace(null) : Promise.resolve(true);
    }
    if (currentKey && samePowerScope(currentKey, scope) && owner.getSnapshot()) {
      rebuild();
      return Promise.resolve(true);
    }
    expected = scope;
    const binding = bindSessionPower(session, scope, authority, transport);
    if (!binding) {
      expected = null;
      currentKey = null;
      return owner.getSnapshot() ? owner.replace(null) : Promise.resolve(true);
    }
    currentKey = scope;
    const replaced = owner.replace(binding);
    if (typeof session.state === "string" && typeof session.subscribe === "function") {
      owner.watch(session as unknown as Parameters<typeof owner.watch>[0]);
    }
    rebuild();
    return replaced;
  }

  function subscribeRemote(listener: () => void) {
    try {
      return remote.subscribe(listener);
    } catch {
      return () => {};
    }
  }

  function subscribeConsent(listener: () => void) {
    try {
      return consent.subscribe(listener);
    } catch {
      return () => {};
    }
  }

  function subscribeSession(listener: () => void) {
    if (typeof session.subscribe !== "function") return () => {};
    try {
      return session.subscribe(listener);
    } catch {
      return () => {};
    }
  }

  const onRemote = () => { void reconcile(); };
  const onConsent = () => { void reconcile(); };
  const onSession = () => { void reconcile(); };
  const unsubscribeRemote = subscribeRemote(onRemote);
  const unsubscribeConsent = subscribeConsent(onConsent);
  const unsubscribeSession = subscribeSession(onSession);
  const unsubscribeOwner = owner.subscribe(rebuild);
  reconcile();

  return Object.freeze({
    getSnapshot: () => snapshot,
    subscribe(listener: () => void) {
      if (stopped) return () => {};
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    stop() {
      if (stopPromise) return stopPromise;
      stopped = true;
      release(unsubscribeRemote);
      release(unsubscribeConsent);
      release(unsubscribeSession);
      release(unsubscribeOwner);
      rebuild();
      stopPromise = owner.end();
      return stopPromise;
    },
    retryRelease() {
      return owner.retryRelease().then(released => {
        rebuild();
        return released;
      });
    },
  });
}
