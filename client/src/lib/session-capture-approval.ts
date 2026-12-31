import {
  createSyntheticCaptureCapability, invalidateCaptureCapability,
  type CaptureCapability, type CaptureScope, type CaptureState,
} from "./capture-access.ts";
import { createLiveSurfaceProvider, type LiveSurfaceApproval } from "./live-surface-provider.ts";
import type { MinimapApprovalProvider, SessionMinimapApproval } from "./minimap-session.ts";
import type { RegionCaptureProvider, SessionRegionCaptureApproval } from "./region-capture-session.ts";
import type { CaptureClipboard } from "./region-capture.ts";
import type { SessionServicesProvider } from "./session-services.ts";

/** Host-issued capture approval snapshot stored on one live session connection. */
export type HostCaptureApprovalState = Readonly<{
  display: number;
  surface: number;
  grant: number;
  surfaceEpoch: object;
}>;

/** Structural session surface used by the product capture-approval provider. */
export type HostCaptureSession = {
  readonly id?: unknown;
  readonly state?: unknown;
  readonly mode?: unknown;
  readonly kind?: unknown;
  readonly closedReason?: unknown;
  readonly viewOnly?: unknown;
  readonly viewOnlyPending?: unknown;
  readonly viewOnlyLocked?: unknown;
  readonly privacyWanted?: unknown;
  readonly screen?: unknown;
  readonly displays?: unknown;
  readonly currentDisplay?: unknown;
  readonly shown?: unknown;
  readonly qualityConnection?: unknown;
  readonly transportEpoch?: unknown;
  readonly surfaceEpoch?: unknown;
  readonly captureApproval?: unknown;
  readonly captureCanvas?: unknown;
  readonly subscribe?: (listener: () => void) => () => void;
};

export type HostCaptureSessionServicesOptions = Readonly<{
  session: HostCaptureSession;
  channelCurrent?: () => boolean;
  clipboard?: CaptureClipboard;
}>;

/** Host-approved capture capability for the exact current surface. */
export type HostCaptureGrant = Readonly<{
  scope: CaptureScope;
  capability: CaptureCapability;
  canvas: HTMLCanvasElement;
}>;

/** Read-only notification source for the currently approved host capture grant. */
export type HostCaptureGrantSource = Readonly<{
  getSnapshot(): HostCaptureGrant | undefined;
  subscribe(listener: () => void): () => void;
}>;

export type HostCaptureSessionServices = Readonly<{
  services: SessionServicesProvider;
  /** Current host-approved grant, withdrawn synchronously with the surface approval. */
  approval: HostCaptureGrantSource;
  dispose: () => void;
}>;

type Candidate = Readonly<{
  approval: HostCaptureApprovalState;
  sessionId: string;
  screen: object;
  canvas: object;
  display: object;
  displayIndex: number;
  surfaceEpoch: object;
  qualityConnection: number;
  transportEpoch: number;
  surfaceId: string;
  grantId: string;
}>;

type Bundle = {
  candidate: Candidate;
  capability: CaptureCapability;
  grantListeners: Set<() => void>;
  hostGrant: HostCaptureGrant;
  minimap: SessionMinimapApproval;
  region: SessionRegionCaptureApproval;
  approval: LiveSurfaceApproval;
};

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;

const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value) && value >= 0;

function readApproval(session: HostCaptureSession): HostCaptureApprovalState | undefined {
  const value = session.captureApproval;
  if (!isObject(value) || !isObject(value.surfaceEpoch)) return undefined;
  const { display, surface, grant } = value;
  if (!isIndex(display) || display > 0xff || !isIndex(surface) || surface > 0xffffffff ||
      !isIndex(grant) || grant < 1 || grant > 0xffff) return undefined;
  return value as unknown as HostCaptureApprovalState;
}

function sessionAllowsCapture(session: HostCaptureSession): boolean {
  if (session.state !== "live" || session.closedReason != null) return false;
  if (session.mode !== "desktop") return false;
  if (session.kind !== undefined && session.kind !== null && session.kind !== "desktop") return false;
  if (session.viewOnly || session.viewOnlyPending || session.viewOnlyLocked === true) return false;
  if (session.privacyWanted === true) return false;
  return true;
}

function defaultClipboard(): CaptureClipboard {
  return Object.freeze({
    async prepare(signal: AbortSignal) {
      if (signal?.aborted) throw new Error("aborted");
      const nav = (globalThis as { navigator?: { clipboard?: { write?: (items: unknown[]) => Promise<void> } } }).navigator;
      const Item = (globalThis as { ClipboardItem?: new (items: Record<string, Promise<Blob>>) => unknown }).ClipboardItem;
      if (!nav?.clipboard?.write || !Item) throw new Error("clipboard unavailable");
      return (image: HTMLCanvasElement) => {
        const blob = new Promise<Blob>((resolve, reject) => {
          image.toBlob((value) => value ? resolve(value) : reject(new Error("empty image")), "image/png");
        });
        void nav.clipboard!.write!([new Item({ "image/png": blob })]);
        return undefined;
      };
    },
  });
}

/**
 * Adapt the host-issued capture approval on one connected session into the
 * trusted live-surface provider used by the workspace minimap and region
 * capture. Approval comes only from the host event; the approved display,
 * surface epoch, connection epochs, received canvas, and surface revision must
 * all still match. Any revocation, display/canvas change, reconnect, or
 * session end withdraws the previous capability synchronously.
 */
export function createHostCaptureServices(options: HostCaptureSessionServicesOptions): HostCaptureSessionServices {
  const { session, channelCurrent = () => true } = options;
  if (!isObject(session)) throw new TypeError("Missing host capture session");
  const clipboard = options.clipboard ?? defaultClipboard();
  const listeners = new Set<() => void>();
  let current: Bundle | null = null;
  let disposed = false;
  let refreshing = false;
  let pendingNotify = false;
  let stopSession: (() => void) | undefined;

  function matchesCandidate(candidate: Candidate): boolean {
    try {
      if (disposed || !channelCurrent()) return false;
      if (!sessionAllowsCapture(session)) return false;
      if (session.captureApproval !== candidate.approval) return false;
      if (session.id !== candidate.sessionId || session.screen !== candidate.screen ||
          session.captureCanvas !== candidate.canvas) return false;
      if (!Array.isArray(session.displays) || session.currentDisplay !== candidate.displayIndex ||
          session.displays[candidate.displayIndex] !== candidate.display) return false;
      if (!Array.isArray(session.shown) || session.shown.length !== 1 ||
          session.shown[0] !== candidate.displayIndex) return false;
      if (session.surfaceEpoch !== candidate.surfaceEpoch ||
          session.qualityConnection !== candidate.qualityConnection ||
          session.transportEpoch !== candidate.transportEpoch) return false;
      const contains = (candidate.screen as { contains?: unknown }).contains;
      if (typeof contains === "function" &&
          !(contains as (node: unknown) => boolean).call(candidate.screen, candidate.canvas)) return false;
      return true;
    } catch {
      return false;
    }
  }

  function readCandidate(): Candidate | undefined {
    try {
      if (disposed || !channelCurrent() || !sessionAllowsCapture(session)) return undefined;
      const approval = readApproval(session);
      if (!approval) return undefined;
      const { screen, displays, shown, captureCanvas, currentDisplay, surfaceEpoch } = session;
      const epoch = session.qualityConnection;
      const transportEpoch = session.transportEpoch;
      const sessionId = session.id;
      if (typeof sessionId !== "string" || !sessionId) return undefined;
      if (!isObject(screen) || !isObject(captureCanvas) || !Array.isArray(displays)) return undefined;
      if (!isIndex(currentDisplay) || currentDisplay !== approval.display) return undefined;
      if (currentDisplay >= displays.length || !isObject(displays[currentDisplay])) return undefined;
      if (!Array.isArray(shown) || shown.length !== 1 || shown[0] !== currentDisplay) return undefined;
      if (!isObject(surfaceEpoch) || surfaceEpoch !== approval.surfaceEpoch) return undefined;
      if (!isIndex(epoch) || !isIndex(transportEpoch)) return undefined;
      const contains = (screen as { contains?: unknown }).contains;
      if (typeof contains === "function" &&
          !(contains as (node: unknown) => boolean).call(screen, captureCanvas)) return undefined;
      const surfaceId = `host:${approval.display}:${approval.surface}`;
      return {
        approval,
        sessionId,
        screen,
        canvas: captureCanvas,
        display: displays[currentDisplay],
        displayIndex: currentDisplay,
        surfaceEpoch,
        qualityConnection: epoch,
        transportEpoch,
        surfaceId,
        grantId: `${surfaceId}:${approval.grant}`,
      };
    } catch {
      return undefined;
    }
  }

  function sameCandidate(a: Candidate, b: Candidate): boolean {
    return a === b || (
      a.approval === b.approval && a.sessionId === b.sessionId && a.screen === b.screen &&
      a.canvas === b.canvas && a.display === b.display && a.displayIndex === b.displayIndex &&
      a.surfaceEpoch === b.surfaceEpoch && a.qualityConnection === b.qualityConnection &&
      a.transportEpoch === b.transportEpoch && a.surfaceId === b.surfaceId &&
      a.grantId === b.grantId
    );
  }

  function notifyListeners() {
    for (const listener of [...listeners]) {
      try { listener(); } catch { /* One broken observer must not block the rest. */ }
    }
  }

  function withdraw(bundle: Bundle) {
    for (const listener of [...bundle.grantListeners]) {
      try { listener(); } catch { /* Continue withdrawing independent bindings. */ }
    }
    bundle.grantListeners.clear();
    invalidateCaptureCapability(bundle.capability);
  }

  const minimapProvider: MinimapApprovalProvider = Object.freeze({
    getSnapshot: () => {
      refresh(false);
      return current?.minimap;
    },
    subscribe: (changed: () => void) => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  });

  const regionProvider: RegionCaptureProvider = Object.freeze({
    getSnapshot: () => {
      refresh(false);
      return current?.region;
    },
    subscribe: (changed: () => void) => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  });

  const approvalProvider: HostCaptureGrantSource = Object.freeze({
    getSnapshot: () => {
      refresh(false);
      return current?.hostGrant;
    },
    subscribe: (changed: () => void) => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  });

  const source = Object.freeze({
    getSnapshot: () => {
      refresh(false);
      return current?.approval ?? null;
    },
    subscribe: (changed: () => void) => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  });

  function createBundle(candidate: Candidate): Bundle {
    const scope: CaptureScope = Object.freeze({
      sessionId: candidate.sessionId,
      surfaceId: candidate.surfaceId,
      grantId: candidate.grantId,
    });
    const grantListeners = new Set<() => void>();
    let bundle: Bundle | undefined;
    const captureState: CaptureState = Object.freeze({
      active: true,
      scope,
      canvas: candidate.canvas as HTMLCanvasElement,
      captureConsent: "allow",
      captureModule: "allow",
      copyModule: "allow",
      copyPolicy: "allow",
      protection: "clear",
    });
    const capability = createSyntheticCaptureCapability({
      scope,
      canvas: candidate.canvas as HTMLCanvasElement,
      current: () => (bundle !== undefined && current === bundle && matchesCandidate(candidate)
        ? captureState : undefined),
      subscribe(changed: () => void) {
        grantListeners.add(changed);
        return () => { grantListeners.delete(changed); };
      },
    });
    const minimap: SessionMinimapApproval = Object.freeze({
      session: session as never,
      screen: candidate.screen as HTMLDivElement,
      canvas: candidate.canvas as HTMLCanvasElement,
      epoch: candidate.qualityConnection,
      approval: Object.freeze({
        sessionId: candidate.sessionId,
        surfaceId: candidate.surfaceId,
        capability,
      }),
    });
    const region: SessionRegionCaptureApproval = Object.freeze({
      enabled: true as const,
      session: session as never,
      canvas: candidate.canvas as HTMLCanvasElement,
      epoch: candidate.qualityConnection,
      transportEpoch: candidate.transportEpoch as never,
      capability,
      clipboard,
    });
    const hostGrant: HostCaptureGrant = Object.freeze({
      scope,
      capability,
      canvas: candidate.canvas as HTMLCanvasElement,
    });
    const approval: LiveSurfaceApproval = Object.freeze({
      session: session as object,
      screen: candidate.screen,
      display: candidate.display,
      displayIndex: candidate.displayIndex,
      canvas: candidate.canvas,
      grant: capability,
      surfaceEpoch: candidate.surfaceEpoch,
      minimap: minimapProvider,
      region: regionProvider,
    });
    const created: Bundle = { candidate, capability, grantListeners, hostGrant, minimap, region, approval };
    bundle = created;
    return created;
  }

  function reconcile(shouldNotify: boolean) {
    const candidate = readCandidate();
    if (!candidate) {
      if (current) {
        const previous = current;
        current = null;
        withdraw(previous);
        if (shouldNotify) notifyListeners();
      }
      return;
    }
    if (current && sameCandidate(current.candidate, candidate)) return;
    const next = createBundle(candidate);
    const previous = current;
    current = next;
    if (previous) withdraw(previous);
    if (shouldNotify) notifyListeners();
  }

  function refresh(shouldNotify: boolean) {
    if (disposed) return;
    if (refreshing) {
      if (shouldNotify) pendingNotify = true;
      return;
    }
    refreshing = true;
    try {
      let notify = shouldNotify;
      for (;;) {
        pendingNotify = false;
        reconcile(notify);
        if (!pendingNotify || disposed) break;
        notify = true;
      }
    } finally {
      refreshing = false;
    }
  }

  if (typeof session.subscribe === "function") {
    try {
      const off = session.subscribe(() => refresh(true));
      if (typeof off === "function") stopSession = off;
    } catch { /* Session changes still revalidate on every read. */ }
  }
  const provider = createLiveSurfaceProvider({ session: session as never, approval: source });
  refresh(true);

  return {
    services: provider,
    approval: approvalProvider,
    dispose() {
      if (disposed) return;
      disposed = true;
      const stop = stopSession;
      stopSession = undefined;
      try { stop?.(); } catch { /* The session is already detached. */ }
      try { provider.dispose(); } catch { /* Teardown is best-effort. */ }
      const previous = current;
      current = null;
      if (previous) withdraw(previous);
      notifyListeners();
      listeners.clear();
    },
  };
}

export const createHostCaptureSessionServices = createHostCaptureServices;
