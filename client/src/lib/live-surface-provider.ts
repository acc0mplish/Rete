import { syntheticCaptureGrant, type CaptureCapability } from "./capture-access.ts";
import type { LiveSurfaceSnapshot } from "./live-surface.ts";
import type { MinimapApprovalProvider, SessionMinimapApproval } from "./minimap-session.ts";
import type { RegionCaptureProvider, SessionRegionCaptureApproval } from "./region-capture-session.ts";
import type { SessionServicesProvider, SessionServicesSession, SessionServicesSnapshot } from "./session-services.ts";

/** Structural session surface; RemoteSession satisfies this shape. */
export type LiveSurfaceSession = {
  readonly id?: unknown; readonly kind?: unknown; readonly state?: unknown; readonly mode?: unknown;
  readonly viewOnly?: unknown; readonly viewOnlyPending?: unknown; readonly viewOnlyLocked?: unknown;
  readonly qualityConnection?: unknown; readonly transportEpoch?: unknown; readonly surfaceEpoch?: unknown;
  readonly screen?: unknown;
  readonly displays?: unknown; readonly currentDisplay?: unknown; readonly shown?: unknown;
  readonly subscribe?: (listener: () => void) => () => void;
};

/** Explicit host authorization for one exact screen, display, canvas and grant. */
export type LiveSurfaceApproval = Readonly<{
  session: object; screen: object; display: object; displayIndex: number; canvas: object;
  grant: CaptureCapability; surfaceEpoch?: object; minimap?: MinimapApprovalProvider;
  region?: RegionCaptureProvider; watermark?: LiveSurfaceSnapshot["watermark"];
}>;

/** Trusted approval source. Snapshots are immutable and changes are signalled synchronously. */
export type LiveSurfaceApprovalSource = Readonly<{
  getSnapshot(): LiveSurfaceApproval | null | undefined;
  subscribe(listener: () => void): () => void;
}>;

export type LiveSurfaceProviderOptions = Readonly<{
  session: LiveSurfaceSession;
  approval: LiveSurfaceApprovalSource;
}>;

type Watermark = NonNullable<LiveSurfaceSnapshot["watermark"]>;
type Slot<P, S> = {
  provider: P; wrapper: P; listeners: Set<() => void>; accepted: S | undefined; off?: () => void;
};
type Binding = {
  approval: LiveSurfaceApproval; screen: object; display: object; displayIndex: number;
  canvas: object; grant: CaptureCapability; qualityConnection: unknown; transportEpoch: unknown;
  surfaceEpoch?: object; surfaceId?: string; watermark?: Watermark;
  minimap?: Slot<MinimapApprovalProvider, SessionMinimapApproval>;
  region?: Slot<RegionCaptureProvider, SessionRegionCaptureApproval>;
  snapshot: SessionServicesSnapshot; revoked: boolean;
};
type ConnectionPin = { qualityConnection: unknown; transportEpoch: unknown; stale: boolean };

const isObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === "object" && value !== null;
const isIndex = (value: unknown): value is number =>
  typeof value === "number" && Number.isSafeInteger(value);
function copyWatermark(value: unknown): Watermark | undefined {
  if (!isObject(value) || value.source !== "host") return undefined;
  const { applied, observedAt, expiresAt, receivedAt, organization, sessionReference, display, generation, frame, trace, proof } = value;
  if (typeof applied !== "boolean" || !isIndex(observedAt) || !isIndex(expiresAt)) return undefined;
  let receipt: number | undefined;
  if (receivedAt !== undefined) {
    if (!isIndex(receivedAt) || receivedAt < 0) return undefined;
    receipt = receivedAt;
  }
  const base: Watermark = {
    source: "host",
    applied,
    observedAt,
    expiresAt,
    ...(receipt !== undefined ? { receivedAt: receipt } : {}),
  };
  const hasIdentity = organization !== undefined || sessionReference !== undefined ||
    display !== undefined || generation !== undefined || frame !== undefined ||
    trace !== undefined || proof !== undefined;
  if (!hasIdentity) return base;
  const nonNegative = (v: unknown): v is number => isIndex(v) && v >= 0;
  const positive = (v: unknown): v is number => isIndex(v) && v >= 1;
  if (!nonNegative(organization) || !positive(sessionReference) ||
      !nonNegative(display) || !positive(generation) || !positive(frame) ||
      !nonNegative(trace) || proof !== "encoderAccepted") return undefined;
  if (applied && (organization === 0 || trace === 0)) return undefined;
  return {
    ...base,
    organization,
    sessionReference,
    display,
    generation,
    frame,
    trace,
    proof: "encoderAccepted",
  };
}

/** Both absent, or the exact same non-null reference; one-sided or primitive tokens never match. */
const surfaceEpochMatches = (a: unknown, b: unknown): boolean =>
  a == null && b == null ? true : isObject(a) && isObject(b) && Object.is(a, b);

const sameWatermark = (a: Watermark | undefined, b: Watermark | undefined) =>
  a === b || (!!a && !!b && a.source === b.source && a.applied === b.applied &&
    a.observedAt === b.observedAt && a.expiresAt === b.expiresAt &&
    a.receivedAt === b.receivedAt &&
    a.organization === b.organization && a.sessionReference === b.sessionReference &&
    a.display === b.display && a.generation === b.generation && a.frame === b.frame &&
    a.trace === b.trace && a.proof === b.proof);

function validSession(session: LiveSurfaceSession): boolean {
  if (!isObject(session)) return false;
  const { state, mode, kind, id, screen, displays, currentDisplay, shown, qualityConnection, transportEpoch } = session;
  if (state !== "live" || mode !== "desktop") return false;
  if (kind !== undefined && kind !== null && kind !== "desktop") return false;
  if (session.viewOnly || session.viewOnlyPending || session.viewOnlyLocked) return false;
  if (typeof id !== "string" || !id || qualityConnection == null || transportEpoch == null) return false;
  if (!isObject(screen) || !Array.isArray(displays) || !isIndex(currentDisplay) || currentDisplay < 0) return false;
  if (!isObject(displays[currentDisplay])) return false;
  if (!Array.isArray(shown) || shown.length !== 1) return false;
  return isIndex(shown[0]) && shown[0] === currentDisplay;
}

function validApproval(session: LiveSurfaceSession, value: unknown): value is LiveSurfaceApproval {
  if (!isObject(value) || !isObject(value.screen) || !isObject(value.display) ||
      !isObject(value.canvas) || !isObject(value.grant)) return false;
  const index = value.displayIndex;
  if (value.session !== session || value.screen !== session.screen || !isIndex(index) ||
      index !== session.currentDisplay || (session.displays as readonly unknown[])[index] !== value.display) return false;
  const grant = syntheticCaptureGrant(value.grant as unknown as CaptureCapability);
  return !!grant && Object.is(grant.canvas, value.canvas) && grant.scope.sessionId === session.id &&
    typeof grant.scope.surfaceId === "string" && grant.scope.surfaceId.length > 0 &&
    surfaceEpochMatches(session.surfaceEpoch, value.surfaceEpoch);
}

const isMinimap = (value: unknown): value is MinimapApprovalProvider =>
  isObject(value) && typeof value.getSnapshot === "function" && typeof value.subscribe === "function";
const isRegion = (value: unknown): value is RegionCaptureProvider =>
  isObject(value) && typeof value.getSnapshot === "function" && typeof value.subscribe === "function";
const read = <T>(provider: { getSnapshot(): T | undefined }): T | undefined => {
  try { return provider.getSnapshot(); } catch { return undefined; }
};

function readMinimap(binding: Binding, raw: SessionMinimapApproval | undefined) {
  if (!raw || raw.session !== binding.approval.session || raw.screen !== binding.screen ||
      raw.canvas !== binding.canvas || raw.epoch !== binding.qualityConnection) return undefined;
  const approval = raw.approval;
  const sessionId = (binding.approval.session as unknown as LiveSurfaceSession).id;
  if (!approval || typeof sessionId !== "string" || approval.sessionId !== sessionId ||
      typeof approval.surfaceId !== "string" || !approval.surfaceId) return undefined;
  const grant = syntheticCaptureGrant(approval.capability);
  return grant && Object.is(grant.canvas, binding.canvas) && grant.scope.sessionId === sessionId &&
    typeof binding.surfaceId === "string" && grant.scope.surfaceId === binding.surfaceId &&
    grant.scope.surfaceId === approval.surfaceId ? raw : undefined;
}

function readRegion(binding: Binding, raw: SessionRegionCaptureApproval | undefined) {
  if (!raw || raw.enabled !== true || raw.session !== binding.approval.session ||
      raw.canvas !== binding.canvas || raw.epoch !== binding.qualityConnection ||
      raw.transportEpoch !== binding.transportEpoch || !isObject(raw.clipboard)) return undefined;
  const grant = syntheticCaptureGrant(raw.capability);
  const sessionId = (binding.approval.session as unknown as LiveSurfaceSession).id;
  return grant && typeof sessionId === "string" && Object.is(grant.canvas, binding.canvas) &&
    grant.scope.sessionId === sessionId && typeof binding.surfaceId === "string" &&
    grant.scope.surfaceId === binding.surfaceId ? raw : undefined;
}

function notify(listeners: Iterable<() => void>) {
  for (const listener of [...listeners]) {
    try { listener(); } catch { /* One broken observer must not block the rest. */ }
  }
}

/**
 * Adapt an explicit trusted live-surface approval into SessionServicesProvider.
 * Surface evidence and derived minimap/region providers are withdrawn on any
 * approval, canvas, grant, connection or session lifecycle change; nothing is
 * approved synthetically and absent providers stay absent.
 */
export function createLiveSurfaceProvider(options: LiveSurfaceProviderOptions): SessionServicesProvider & { dispose(): void } {
  const { session, approval: source } = options;
  if (!isObject(source) || typeof source.getSnapshot !== "function" || typeof source.subscribe !== "function") {
    throw new TypeError("Missing trusted live surface approval source");
  }
  const listeners = new Set<() => void>();
  const releases: (() => void)[] = [];
  const pins = new WeakMap<object, ConnectionPin>();
  let active: Binding | undefined;
  let disposed = false;
  let refreshing = false;
  let pendingRefresh = false;

  /** Pin connection and transport epochs to an approval the first time it is accepted. */
  function connectionCurrent(value: LiveSurfaceApproval): boolean {
    let pin = pins.get(value);
    if (!pin) {
      pin = { qualityConnection: session.qualityConnection, transportEpoch: session.transportEpoch, stale: false };
      pins.set(value, pin);
    } else if (session.qualityConnection !== pin.qualityConnection || session.transportEpoch !== pin.transportEpoch) {
      pin.stale = true;
    }
    return !pin.stale && session.qualityConnection === pin.qualityConnection &&
      session.transportEpoch === pin.transportEpoch;
  }

  function bindingCurrent(binding: Binding, known?: LiveSurfaceApproval): boolean {
    if (disposed || binding.revoked || active !== binding) return false;
    try {
      if (!validSession(session)) return false;
      const approval = known ?? source.getSnapshot();
      if (approval !== binding.approval || !validApproval(session, approval)) return false;
      if (!connectionCurrent(binding.approval)) return false;
      if (approval.screen !== binding.screen || approval.display !== binding.display ||
          approval.displayIndex !== binding.displayIndex || approval.canvas !== binding.canvas ||
          approval.grant !== binding.grant || session.screen !== binding.screen ||
          session.currentDisplay !== binding.displayIndex ||
          (session.displays as readonly unknown[])[binding.displayIndex] !== binding.display ||
          session.qualityConnection !== binding.qualityConnection ||
          session.transportEpoch !== binding.transportEpoch ||
          !surfaceEpochMatches(approval.surfaceEpoch, binding.surfaceEpoch) ||
          !surfaceEpochMatches(session.surfaceEpoch, binding.surfaceEpoch)) return false;
      if ((binding.minimap?.provider) !== (isMinimap(approval.minimap) ? approval.minimap : undefined)) return false;
      if ((binding.region?.provider) !== (isRegion(approval.region) ? approval.region : undefined)) return false;
      return sameWatermark(copyWatermark(approval.watermark), binding.watermark);
    } catch {
      return false;
    }
  }

  function createBinding(approval: LiveSurfaceApproval): Binding {
    const normalized = syntheticCaptureGrant(approval.grant);
    if (!normalized) throw new TypeError("Unbound live surface grant");
    const binding = {
      approval,
      screen: approval.screen,
      display: approval.display,
      displayIndex: approval.displayIndex,
      canvas: approval.canvas,
      grant: approval.grant,
      qualityConnection: session.qualityConnection,
      transportEpoch: session.transportEpoch,
      surfaceEpoch: approval.surfaceEpoch,
      surfaceId: normalized.scope.surfaceId,
      watermark: copyWatermark(approval.watermark),
      revoked: false,
    } as Binding;
    const makeSlot = <P, S>(provider: P, get: () => S | undefined, check: (raw: S | undefined) => S | undefined) => {
      const slotListeners = new Set<() => void>();
      const wrapper = {
        getSnapshot: () => bindingCurrent(binding) ? check(get()) : undefined,
        subscribe: (changed: () => void) => {
          slotListeners.add(changed);
          return () => { slotListeners.delete(changed); };
        },
      } as unknown as P;
      return { provider, wrapper, listeners: slotListeners, accepted: check(get()) } as Slot<P, S>;
    };
    if (isMinimap(approval.minimap)) {
      const provider = approval.minimap;
      binding.minimap = makeSlot(provider, () => read(provider), (raw) => readMinimap(binding, raw));
    }
    if (isRegion(approval.region)) {
      const provider = approval.region;
      binding.region = makeSlot(provider, () => read(provider), (raw) => readRegion(binding, raw));
    }
    const surface: LiveSurfaceSnapshot = {
      screen: binding.screen,
      display: binding.display,
      displayIndex: binding.displayIndex,
      ...(binding.surfaceEpoch ? { surfaceEpoch: binding.surfaceEpoch } : {}),
      ...(binding.minimap ? { minimap: binding.minimap.wrapper } : {}),
      ...(binding.region ? { region: binding.region.wrapper } : {}),
      ...(binding.watermark ? { watermark: binding.watermark } : {}),
    };
    binding.snapshot = Object.freeze({
      session: session as SessionServicesSession,
      qualityConnection: binding.qualityConnection,
      transportEpoch: binding.transportEpoch,
      surface: Object.freeze(surface),
    });
    return binding;
  }

  function attach(binding: Binding) {
    for (const slot of [binding.minimap, binding.region]) {
      if (!slot) continue;
      try {
        const off = slot.provider.subscribe(() => refresh(true));
        if (typeof off === "function") slot.off = off;
      } catch { /* Pending changes are still revalidated on every read. */ }
    }
  }

  function revoke(binding: Binding) {
    binding.revoked = true;
    for (const slot of [binding.minimap, binding.region]) {
      if (!slot) continue;
      try { slot.off?.(); } catch { /* The source is already detached. */ }
      slot.off = undefined;
      notify(slot.listeners);
      slot.listeners.clear();
    }
  }

  function syncSlot(slot: Binding["minimap"] | Binding["region"], value: unknown, shouldNotify: boolean) {
    if (!slot || value === slot.accepted) return;
    slot.accepted = value as never;
    if (shouldNotify) notify(slot.listeners);
  }

  function reconcile(shouldNotify: boolean) {
    let approval: LiveSurfaceApproval | undefined;
    try {
      const value = source.getSnapshot();
      if (validSession(session) && validApproval(session, value) && connectionCurrent(value)) approval = value;
    } catch { approval = undefined; }
    const previous = active;
    if (approval && previous && bindingCurrent(previous, approval)) {
      syncSlot(previous.minimap, previous.minimap
        ? readMinimap(previous, read(previous.minimap.provider)) : undefined, shouldNotify);
      syncSlot(previous.region, previous.region
        ? readRegion(previous, read(previous.region.provider)) : undefined, shouldNotify);
      return;
    }
    let next: Binding | undefined;
    if (approval) {
      try { next = createBinding(approval); } catch { next = undefined; }
    }
    active = next;
    if (previous) revoke(previous);
    if (next && !disposed) attach(next);
    if (shouldNotify && (previous?.snapshot ?? null) !== (next?.snapshot ?? null)) notify(listeners);
  }

  function refresh(shouldNotify: boolean) {
    if (disposed) return;
    if (refreshing) {
      // Queue reentrant change notifications; reads during refresh stay recursive-free.
      if (shouldNotify) pendingRefresh = true;
      return;
    }
    refreshing = true;
    try {
      let notifyNow = shouldNotify;
      for (;;) {
        pendingRefresh = false;
        reconcile(notifyNow);
        if (!pendingRefresh || disposed) break;
        notifyNow = true;
      }
    } finally {
      refreshing = false;
    }
  }

  const offApproval = source.subscribe(() => refresh(true));
  if (typeof offApproval !== "function") throw new Error("Missing approval subscription cleanup");
  releases.push(offApproval);
  if (typeof session.subscribe === "function") {
    try {
      const offSession = session.subscribe(() => refresh(true));
      if (typeof offSession === "function") releases.push(offSession);
    } catch { /* Session changes still revalidate on read. */ }
  }
  refresh(false);
  return {
    getSnapshot() {
      if (disposed) return null;
      refresh(false);
      return active?.snapshot ?? null;
    },
    subscribe(changed) {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      for (const off of releases.splice(0).reverse()) {
        try { off(); } catch { /* Continue releasing independent subscriptions. */ }
      }
      const previous = active;
      active = undefined;
      if (previous) revoke(previous);
      notify(listeners);
      listeners.clear();
    },
  };
}
