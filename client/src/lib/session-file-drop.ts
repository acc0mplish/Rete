import type { DropAccess, DropAccessSource } from "./drop-access.ts";
import type { RemoteSession } from "./session.ts";
import type { store as sessionStore } from "./store.ts";

type SessionScope = Pick<RemoteSession, "id" | "state" | "qualityConnection" | "transportEpoch" | "viewOnly"
  | "viewOnlyPending" | "viewOnlyLocked" | "closedReason" | "subscribe">;
type ActiveStore = Pick<typeof sessionStore, "get" | "subscribe">;
type Visibility = Pick<Document, "hidden" | "addEventListener" | "removeEventListener">;

export type SessionFileDropGrant = Readonly<{
  session: SessionScope;
  epoch: number;
  transportEpoch: RemoteSession["transportEpoch"];
  access: DropAccess;
}>;

/** Trusted in-process opt-in. Snapshots are immutable and every transition is published synchronously. */
export type SessionFileDropBinding = Readonly<{
  getSnapshot: () => SessionFileDropGrant | undefined;
  subscribe: (changed: () => void) => () => void;
}>;

const inactive: DropAccess = {
  enabled: false, sessionEpoch: null, platform: "web", direction: "upload", route: "relay",
  filePolicy: "deny", directions: { upload: false, download: false },
  negotiated: { independent: false, clipboard: false },
};

export function sessionFileDropSource(session: SessionScope, binding: SessionFileDropBinding,
  store: ActiveStore, doc: Visibility): DropAccessSource {
  let previous: SessionFileDropGrant | undefined;
  let revision = 0;
  let current = inactive;

  function scopedGrant() {
    const state = store.get();
    if (doc.hidden || state.consoleHidden || state.view !== session.id ||
        state.sessions.find(({ id }) => id === state.view) !== session ||
        state.parkedTabs.some((candidate) => candidate === session) ||
        session.state !== "live" || session.closedReason || session.viewOnly ||
        session.viewOnlyPending || session.viewOnlyLocked !== false) return undefined;

    const grant = binding.getSnapshot();
    if (grant?.session === session && Number.isSafeInteger(grant.epoch) &&
        grant.epoch === session.qualityConnection && grant.transportEpoch === session.transportEpoch &&
        grant.access.platform === "web") return grant;
  }

  return {
    snapshot() {
      let grant: SessionFileDropGrant | undefined;
      try { grant = scopedGrant(); } catch { /* A missing verdict denies access. */ }
      if (grant !== previous) {
        previous = grant;
        // Rotate on every published grant change, including an allow-to-allow transition.
        current = grant ? {
          ...grant.access,
          sessionEpoch: grant.access.sessionEpoch ? String(++revision) : null,
        } : inactive;
      }
      return current;
    },
    subscribe(changed) {
      const offBinding = binding.subscribe(changed);
      const offSession = session.subscribe(changed);
      const offStore = store.subscribe(changed);
      doc.addEventListener("visibilitychange", changed);
      return () => {
        doc.removeEventListener("visibilitychange", changed);
        offStore();
        offSession();
        offBinding();
      };
    },
  };
}

export function hasSessionFileDropScope(access: DropAccess): boolean {
  return access !== inactive;
}
