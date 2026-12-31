import {
  captureDenial, createSyntheticCaptureCapability, invalidateCaptureCapability, onCaptureInvalidated,
  syntheticCaptureGrant, type CaptureCapability,
} from "./capture-access.ts";
import type { CaptureClipboard } from "./region-capture.ts";
import { watchRegionCapturePage, type RegionCaptureSetting } from "./region-capture-profile.ts";
import type { RemoteSession } from "./session.ts";
import type { store as sessionStore } from "./store.ts";

export type SessionRegionCaptureApproval = Readonly<{
  enabled: true;
  session: RemoteSession;
  canvas: HTMLCanvasElement;
  epoch: number;
  transportEpoch: RemoteSession["transportEpoch"];
  capability: CaptureCapability;
  clipboard: CaptureClipboard;
}>;

/** Injected by a trusted synthetic provider. Snapshots are immutable and changes are synchronous. */
export type RegionCaptureProvider = Readonly<{
  getSnapshot: () => SessionRegionCaptureApproval | undefined;
  subscribe: (changed: () => void) => () => void;
}>;

type ActiveStore = Pick<typeof sessionStore, "get" | "subscribe">;
type Editor = {
  scope: NonNullable<ReturnType<typeof syntheticCaptureGrant>>["scope"];
  capability: CaptureCapability;
  clipboard: CaptureClipboard;
};

const revoked = new WeakSet<CaptureCapability>();
// Surface tokens are pinned to the first approval snapshot identity observed for them,
// including across watcher remounts. Older fixtures without surfaceEpoch stay compatible:
// both the pinned and current token are undefined and compare equal.
const surfaceEpochPins = new WeakMap<SessionRegionCaptureApproval, unknown>();
const staleSurfaceSnapshots = new WeakSet<SessionRegionCaptureApproval>();

function surfaceEpochOf(session: RemoteSession): unknown {
  return (session as unknown as { surfaceEpoch?: unknown }).surfaceEpoch;
}

function matchesSurfaceEpoch(snapshot: SessionRegionCaptureApproval, session: RemoteSession) {
  if (staleSurfaceSnapshots.has(snapshot)) return false;
  if (!surfaceEpochPins.has(snapshot)) {
    surfaceEpochPins.set(snapshot, surfaceEpochOf(session));
    return true;
  }
  if (Object.is(surfaceEpochOf(session), surfaceEpochPins.get(snapshot))) return true;
  // Once the surface has changed, a stale snapshot stays stale even if the token
  // is later reused (for example an A-B-A surface or transport switch).
  staleSurfaceSnapshots.add(snapshot);
  return false;
}

export function watchSessionRegionCapture(
  session: RemoteSession, host: HTMLDivElement, store: ActiveStore, provider: RegionCaptureProvider,
  setting: Pick<RegionCaptureSetting, "get" | "subscribe">, publish: (editor?: Editor) => void,
) {
  const doc = host.ownerDocument;
  let pageHidden = false;
  let ready = false;
  let arming = false;
  let watching = true;
  let approval: SessionRegionCaptureApproval | undefined;
  let editor: Editor | undefined;
  let offApproval: (() => void) | undefined;
  let observer: MutationObserver;

  function checkMutations(records: MutationRecord[]) {
    const canvas = approval?.canvas;
    if (canvas && records.some(record =>
      (record.type === "attributes" && record.target === canvas &&
        (record.attributeName === "width" || record.attributeName === "height")) ||
      Array.from(record.removedNodes).some(node =>
        node === canvas || node === session.screen || node.contains(canvas)))) clear(true);
  }

  function currentState(snapshot: SessionRegionCaptureApproval) {
    if (!matchesSurfaceEpoch(snapshot, session)) return undefined;
    const state = store.get();
    const { canvas, epoch, transportEpoch, capability } = snapshot;
    const grant = syntheticCaptureGrant(capability);
    if (!(snapshot.enabled === true && snapshot.session === session && grant && grant.canvas === canvas &&
      grant.scope.sessionId === session.id && !revoked.has(capability) &&
      Number.isSafeInteger(epoch) && session.qualityConnection === epoch && session.transportEpoch === transportEpoch &&
      state.view === session.id && state.sessions.find(candidate => candidate.id === state.view) === session &&
      !state.parkedTabs.includes(session) && !state.consoleHidden && session.state === "live" &&
      !session.application && (!session.extension || session.extensionState === "on") && !session.privacyWanted &&
      host.isConnected && session.screen.parentElement === host && canvas.parentElement === session.screen &&
      canvas.ownerDocument === doc && canvas.matches("canvas.remote-canvas") &&
      setting.get() && !doc.hidden && !pageHidden)) return undefined;
    const current = grant.current();
    return captureDenial(grant.scope, canvas, current) ? undefined : current;
  }

  function clear(revoke: boolean) {
    const previous = editor;
    editor = undefined;
    if (revoke && approval) revoked.add(approval.capability);
    approval = undefined;
    if (previous) invalidateCaptureCapability(previous.capability);
    offApproval?.();
    offApproval = undefined;
    if (previous && watching) publish();
  }

  function refresh() {
    if (!ready || !watching || arming) return;
    try {
      checkMutations(observer.takeRecords());
      const next = provider.getSnapshot();
      if (approval && (next !== approval || !editor || !syntheticCaptureGrant(editor.capability)?.current())) clear(true);
      if (approval || !next || !currentState(next)) return;
      const grant = syntheticCaptureGrant(next.capability);
      if (!grant) return;
      const { width, height } = next.canvas;
      const current = () => {
        try {
          checkMutations(observer.takeRecords());
          if (watching && approval === next && provider.getSnapshot() === next &&
              next.canvas.width === width && next.canvas.height === height) {
            const state = currentState(next);
            // A canvas reset can restore both dimensions before observer delivery.
            checkMutations(observer.takeRecords());
            return approval === next ? state : undefined;
          }
        } catch { /* An unreadable approval is unusable. */ }
        return undefined;
      };
      // Subscribe before exposing the derived capability. Synchronous notifications during
      // subscription are covered by the recheck immediately after it returns.
      approval = next;
      arming = true;
      try {
        const off = grant.subscribe(refresh);
        if (typeof off !== "function") throw new Error("Missing capture approval cleanup");
        const offInvalidated = onCaptureInvalidated(next.capability, refresh);
        offApproval = () => {
          offInvalidated();
          try { off(); } catch { /* The source is already detached. */ }
        };
      } finally {
        arming = false;
      }
      if (!current()) {
        clear(true);
        return;
      }
      const capability = createSyntheticCaptureCapability({
        scope: grant.scope, canvas: next.canvas, current, subscribe: () => () => {},
      });
      editor = { scope: grant.scope, capability, clipboard: next.clipboard };
      publish(editor);
    } catch {
      clear(true);
    }
  }

  const releases: (() => void)[] = [];
  function stop() {
    watching = false;
    if (approval) checkMutations(observer.takeRecords());
    clear(false);
    for (const release of releases.splice(0).reverse()) {
      try { release(); } catch { /* Release the other independent observers. */ }
    }
  }

  try {
    const Observer = doc.defaultView?.MutationObserver;
    if (!Observer) return stop;
    observer = new Observer(records => {
      checkMutations(records);
      refresh();
    });
    observer.observe(host, { subtree: true, childList: true, attributes: true, attributeFilter: ["width", "height"] });
    releases.push(() => observer.disconnect());
    releases.push(watchRegionCapturePage(doc, page => { pageHidden = page.pageHidden; refresh(); }));
    for (const subscribe of [provider.subscribe.bind(provider), setting.subscribe, store.subscribe, session.subscribe]) {
      const release = subscribe(refresh);
      if (typeof release !== "function") throw new Error("Missing capture subscription cleanup");
      releases.push(release);
    }
    ready = true;
    refresh();
  } catch {
    stop();
  }
  return stop;
}
