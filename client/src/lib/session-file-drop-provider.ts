// Web producer for SessionFileDropBinding.
//
// Authorization and clipboard.files negotiation are separate trusted inputs.
// Neither is inferred from session flags, and no entitlement or feature flag is
// defaulted. Both must be bound to the exact channel, session, connection and
// transport epoch that is still live before a grant is published.
import type { DropAccess } from "./drop-access.ts";
import type { SessionFileDropBinding, SessionFileDropGrant } from "./session-file-drop.ts";
import type { RemoteSession } from "./session.ts";

export type SessionFileDropChannel = Readonly<{
  session: RemoteSession;
  channel: object;
  sid: number;
  qualityConnection: number;
  transportEpoch: number;
}>;

/** Current upload decision for one exact channel. Missing state denies upload. */
export type SessionFileUploadAuthorization = SessionFileDropChannel & Readonly<{
  authorized: boolean;
  route: DropAccess["route"];
  filePolicy: DropAccess["filePolicy"];
  directions: DropAccess["directions"];
}>;

/** Negotiated clipboard.files state for one exact channel. Missing state withdraws the grant. */
export type SessionClipboardFilesNegotiation = SessionFileDropChannel & Readonly<{
  platform: DropAccess["platform"];
  negotiated: DropAccess["negotiated"];
}>;

/** Trusted current upload authority. Snapshots are stable and changes notify synchronously. */
export type SessionFileUploadAuthority = Readonly<{
  getSnapshot: () => SessionFileUploadAuthorization | null | undefined;
  subscribe: (changed: () => void) => () => void;
}>;

/** Trusted negotiated clipboard.files state source with synchronous change notifications. */
export type SessionClipboardFilesNegotiationSource = Readonly<{
  getSnapshot: () => SessionClipboardFilesNegotiation | null | undefined;
  subscribe: (changed: () => void) => () => void;
}>;

export type SessionFileDropBindingOptions = Readonly<{
  session: RemoteSession;
  channel: object;
  uploadAuthorization: SessionFileUploadAuthority;
  clipboardFilesNegotiation: SessionClipboardFilesNegotiationSource;
}>;

function isEpoch(value: unknown): value is number {
  return typeof value === "number" && Number.isSafeInteger(value) && value >= 0;
}

function isChannel(value: object | null | undefined): value is object {
  return value !== null && (typeof value === "object" || typeof value === "function");
}

function validRoute(value: unknown): value is DropAccess["route"] {
  return value === "direct" || value === "relay";
}

function validPolicy(value: unknown): value is DropAccess["filePolicy"] {
  return value === "allow" || value === "downloadOnly" || value === "deny";
}

function validDirections(value: unknown): value is DropAccess["directions"] {
  if (!value || typeof value !== "object") return false;
  const directions = value as Record<string, unknown>;
  return typeof directions.upload === "boolean" && typeof directions.download === "boolean";
}

function validNegotiated(value: unknown): value is DropAccess["negotiated"] {
  if (!value || typeof value !== "object") return false;
  const negotiated = value as Record<string, unknown>;
  return typeof negotiated.independent === "boolean" && typeof negotiated.clipboard === "boolean";
}

type Candidate = Readonly<{ key: readonly unknown[]; grant: SessionFileDropGrant }>;

export function createSessionFileDropBinding(options: SessionFileDropBindingOptions): SessionFileDropBinding {
  const { session, channel, uploadAuthorization, clipboardFilesNegotiation } = options;
  const listeners = new Set<() => void>();
  let currentKey: readonly unknown[] | undefined;
  let snapshot: SessionFileDropGrant | undefined;
  // Last grant published to listeners; reads may cache a newer snapshot first.
  let lastNotified: SessionFileDropGrant | undefined;
  let releaseSources: (() => void) | undefined;

  function matchesChannel(identity: SessionFileDropChannel): boolean {
    return identity.session === session && identity.channel === channel &&
      isEpoch(identity.sid) && identity.sid === session.sid &&
      isEpoch(identity.qualityConnection) && identity.qualityConnection === session.qualityConnection &&
      isEpoch(identity.transportEpoch) && identity.transportEpoch === session.transportEpoch;
  }

  function compute(): Candidate | undefined {
    try {
      if (!isChannel(channel) || !session ||
          session.state !== "live" || session.closedReason != null ||
          session.viewOnly !== false || session.viewOnlyPending !== false || session.viewOnlyLocked !== false ||
          !isEpoch(session.sid) || !isEpoch(session.qualityConnection) || !isEpoch(session.transportEpoch)) {
        return undefined;
      }

      const authorization = uploadAuthorization.getSnapshot();
      if (!authorization || authorization.authorized !== true) return undefined;
      if (!matchesChannel(authorization) ||
          !validRoute(authorization.route) || !validPolicy(authorization.filePolicy) ||
          !validDirections(authorization.directions)) return undefined;

      const negotiation = clipboardFilesNegotiation.getSnapshot();
      if (!negotiation) return undefined;
      if (!matchesChannel(negotiation) || negotiation.platform !== "web" ||
          !validNegotiated(negotiation.negotiated)) return undefined;

      const key = Object.freeze([
        session, channel, session.sid, session.qualityConnection, session.transportEpoch,
        authorization.route, authorization.filePolicy,
        authorization.directions.upload, authorization.directions.download,
        negotiation.negotiated.independent, negotiation.negotiated.clipboard,
      ]);
      if (currentKey && key.length === currentKey.length && key.every((value, index) => Object.is(value, currentKey![index]))) {
        return snapshot ? { key: currentKey, grant: snapshot } : undefined;
      }

      const access: DropAccess = Object.freeze({
        enabled: true,
        platform: "web",
        // The consumer allocates its own revision for each published grant.
        sessionEpoch: "authorized",
        direction: "upload",
        route: authorization.route,
        filePolicy: authorization.filePolicy,
        directions: Object.freeze({
          upload: authorization.directions.upload,
          download: authorization.directions.download,
        }),
        negotiated: Object.freeze({
          independent: negotiation.negotiated.independent,
          clipboard: negotiation.negotiated.clipboard,
        }),
      });
      const grant: SessionFileDropGrant = Object.freeze({
        session,
        epoch: session.qualityConnection as number,
        transportEpoch: session.transportEpoch,
        access,
      });
      return { key, grant };
    } catch {
      // A missing or unreadable verdict denies upload.
      return undefined;
    }
  }

  function sync(notify: boolean) {
    let next: Candidate | undefined;
    try { next = compute(); } catch { next = undefined; }
    if (!next) {
      currentKey = undefined;
      snapshot = undefined;
    } else if (snapshot !== next.grant || currentKey !== next.key) {
      currentKey = next.key;
      snapshot = next.grant;
    }
    if (notify && snapshot !== lastNotified) {
      lastNotified = snapshot;
      notifyListeners();
    }
  }

  function notifyListeners() {
    let failure: unknown;
    let failed = false;
    for (const listener of [...listeners]) {
      try {
        listener();
      } catch (error) {
        if (!failed) {
          failed = true;
          failure = error;
        }
      }
    }
    if (failed) throw failure;
  }

  const changed = () => {
    try {
      sync(true);
    } catch {
      // Listener failures must not leave subscriptions attached in a broken state.
    }
  };

  function attachSources(): () => void {
    const releases: (() => void)[] = [];
    const release = () => {
      for (const off of releases.splice(0).reverse()) {
        try { off(); } catch { /* Release other independent subscriptions. */ }
      }
    };
    try {
      for (const subscribe of [
        () => session.subscribe(changed),
        () => uploadAuthorization.subscribe(changed),
        () => clipboardFilesNegotiation.subscribe(changed),
      ]) {
        const off = subscribe();
        if (typeof off !== "function") throw new Error("Missing file drop source cleanup");
        releases.push(off);
      }
      return release;
    } catch (error) {
      release();
      throw error;
    }
  }

  return {
    getSnapshot() {
      sync(false);
      return snapshot;
    },
    subscribe(listener) {
      listeners.add(listener);
      if (!releaseSources) {
        try {
          releaseSources = attachSources();
        } catch {
          releaseSources = undefined;
        }
        sync(false);
        lastNotified = snapshot;
      }
      return () => {
        if (!listeners.delete(listener)) return;
        if (listeners.size === 0) {
          releaseSources?.();
          releaseSources = undefined;
        }
      };
    },
  };
}
