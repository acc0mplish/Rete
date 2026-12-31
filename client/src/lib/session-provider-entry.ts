import type { RemoteSession } from "./session.ts";
import type { SessionFileDropBinding } from "./session-file-drop.ts";
import type { SessionServicesProvider } from "./session-services.ts";

export type SessionProviderSet = {
  services?: SessionServicesProvider;
  fileDrop?: SessionFileDropBinding;
  dispose?: () => void;
};

export type SessionProviderSource = (
  session: RemoteSession,
) => SessionProviderSet | null | undefined;

type RegisteredCallback = {
  readonly register: (
    session: RemoteSession,
    providers: SessionProviderSet,
  ) => () => void;
};

type SessionSurface = Readonly<{
  id?: unknown;
  sid?: unknown;
  kind?: unknown;
  state?: unknown;
  mode?: unknown;
  qualityConnection?: unknown;
  transportEpoch?: unknown;
  viewOnly?: unknown;
  viewOnlyLocked?: unknown;
  viewOnlyPending?: unknown;
  closed?: unknown;
  closedReason?: unknown;
}>;

type ConnectionIdentity = Readonly<{
  session: RemoteSession;
  id: unknown;
  sid: unknown;
  qualityConnection: unknown;
  transportEpoch: unknown;
}>;

let currentRegistration: RegisteredCallback | null = null;

/** Installs the single active registration slot; teardown only clears its own slot. */
export function installSessionProviderRegistration(
  register: (session: RemoteSession, providers: SessionProviderSet) => () => void,
): () => void {
  const installed: RegisteredCallback = { register };
  currentRegistration = installed;
  return () => {
    if (currentRegistration === installed) currentRegistration = null;
  };
}

function surfaceOf(session: RemoteSession): SessionSurface {
  return session as unknown as SessionSurface;
}

function isConnected(session: RemoteSession): boolean {
  if (!session || typeof session !== "object") return false;
  const view = surfaceOf(session);
  return (
    view.state === "live" &&
    view.kind === "desktop" &&
    view.mode === "desktop" &&
    view.sid != null &&
    view.qualityConnection != null &&
    view.transportEpoch != null &&
    !view.viewOnly &&
    !view.viewOnlyPending &&
    view.viewOnlyLocked === false &&
    view.closed !== true &&
    !view.closedReason
  );
}

function captureIdentity(session: RemoteSession): ConnectionIdentity {
  const view = surfaceOf(session);
  return {
    session,
    id: view.id,
    sid: view.sid,
    qualityConnection: view.qualityConnection,
    transportEpoch: view.transportEpoch,
  };
}

function sameConnection(session: RemoteSession, identity: ConnectionIdentity): boolean {
  if (session !== identity.session) return false;
  const view = surfaceOf(session);
  return (
    view.id === identity.id &&
    view.sid === identity.sid &&
    view.qualityConnection === identity.qualityConnection &&
    view.transportEpoch === identity.transportEpoch
  );
}

function disposeProviders(providers: SessionProviderSet | null | undefined): void {
  if (!providers) return;
  try {
    if (typeof providers.dispose === "function") providers.dispose();
  } catch {
    // Stale provider teardown is best-effort.
  }
}

/**
 * Binds the trusted provider source to one connected session via the installed
 * registration. Providers are created at most once, and are disposed if the
 * connection/registration changes while the factory runs or registration fails.
 * On success the returned handle unregisters and disposes the providers.
 */
export function bindConnectedProviders(
  session: RemoteSession,
  link: { readonly sessionProviders?: SessionProviderSource },
): (() => void) | undefined {
  try {
    const registration = currentRegistration;
    if (!registration) return undefined;
    if (!isConnected(session)) return undefined;

    const source = link?.sessionProviders;
    if (typeof source !== "function") return undefined;

    const identity = captureIdentity(session);
    const providers = source.call(link, session);
    if (providers == null) return undefined;

    let stillValid = false;
    try {
      stillValid =
        isConnected(session) &&
        sameConnection(session, identity) &&
        currentRegistration === registration;
    } catch {
      stillValid = false;
    }
    if (!stillValid) {
      disposeProviders(providers);
      return undefined;
    }

    let unregister: (() => void) | undefined;
    try {
      unregister = registration.register(session, providers);
    } catch {
      disposeProviders(providers);
      return undefined;
    }
    if (typeof unregister !== "function") {
      disposeProviders(providers);
      return undefined;
    }
    const release = unregister;

    let released = false;
    return () => {
      if (released) return;
      released = true;
      try {
        release();
      } catch {
        // Registry teardown is best-effort; the registry owns provider disposal.
      }
    };
  } catch {
    return undefined;
  }
}
