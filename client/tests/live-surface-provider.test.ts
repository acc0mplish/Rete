import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSyntheticCaptureCapability, invalidateCaptureCapability } from "../src/lib/capture-access.ts";
import { createLiveSurfaceProvider } from "../src/lib/live-surface-provider.ts";
import { selectLiveSurface } from "../src/lib/live-surface.ts";
import { selectSessionServices } from "../src/lib/session-services.ts";

const NOW = 1_700_000_000_000;

function capability(canvas: object, sessionId = "s1", surfaceId = "surface-1") {
  return createSyntheticCaptureCapability({
    scope: { sessionId, surfaceId, grantId: "grant-1" },
    canvas: canvas as HTMLCanvasElement,
    current: () => undefined,
    subscribe: () => () => {},
  });
}

function createSession(overrides: Record<string, unknown> = {}) {
  const listeners = new Set<() => void>();
  return {
    id: "s1", kind: "desktop", state: "live", mode: "desktop",
    viewOnly: false, viewOnlyPending: false, viewOnlyLocked: false,
    qualityConnection: 1 as unknown, transportEpoch: 7 as unknown,
    screen: { id: "screen-1" }, displays: [{ id: "display-1" }] as unknown[],
    currentDisplay: 0, shown: [0] as number[],
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    emit() { for (const listener of [...listeners]) listener(); },
    ...overrides,
  };
}

function providerDouble<T>(initial: T | undefined) {
  let current = initial;
  const listeners = new Set<() => void>();
  return {
    provider: {
      getSnapshot: () => current,
      subscribe: (listener: () => void) => {
        listeners.add(listener);
        return () => { listeners.delete(listener); };
      },
    },
    set(next: T | undefined) {
      current = next;
      for (const listener of [...listeners]) listener();
    },
  };
}

function setup() {
  const session = createSession();
  const canvas = { id: "canvas-1" };
  const grant = capability(canvas);
  const minimapSnapshot = {
    session, screen: session.screen, canvas, epoch: session.qualityConnection,
    approval: { sessionId: "s1", surfaceId: "surface-1", capability: capability(canvas) },
  };
  const minimap = providerDouble<unknown>(minimapSnapshot);
  const regionSnapshot = {
    enabled: true as const, session, canvas,
    epoch: session.qualityConnection, transportEpoch: session.transportEpoch,
    capability: capability(canvas), clipboard: {},
  };
  const region = providerDouble<unknown>(regionSnapshot);
  const baseApproval = {
    session, screen: session.screen, display: session.displays[0], displayIndex: 0, canvas, grant,
    minimap: minimap.provider as never, region: region.provider as never,
  };
  const approvalListeners = new Set<() => void>();
  let approval: typeof baseApproval | null = baseApproval;
  const approvalSource = {
    getSnapshot: () => approval,
    subscribe: (listener: () => void) => {
      approvalListeners.add(listener);
      return () => { approvalListeners.delete(listener); };
    },
  };
  const setApproval = (next: typeof baseApproval | null) => {
    approval = next;
    for (const listener of [...approvalListeners]) listener();
  };
  return { session, canvas, grant, baseApproval, approvalSource, setApproval, minimap, minimapSnapshot, region, regionSnapshot };
}
describe("createLiveSurfaceProvider", () => {
  it("does not approve without an explicit trusted approval", () => {
    const { session, baseApproval, approvalSource, setApproval, minimap } = setup();
    setApproval(null);
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    assert.equal(services.getSnapshot(), null);
    for (const bad of [
      { ...baseApproval, session: createSession() },
      { ...baseApproval, screen: { id: "screen-2" } },
      { ...baseApproval, display: { id: "display-2" } },
      { ...baseApproval, displayIndex: 1 },
      { ...baseApproval, canvas: { id: "canvas-2" } },
      { ...baseApproval, grant: capability({ id: "canvas-2" }) },
    ]) {
      setApproval(bad);
      assert.equal(services.getSnapshot(), null);
    }
    minimap.set(undefined);
    setApproval(null);
    assert.equal(services.getSnapshot(), null);
    services.dispose();
  });

  it("exposes the exact bound surface and forwards approved providers", () => {
    const { session, baseApproval, approvalSource, minimapSnapshot, regionSnapshot } = setup();
    const watermark = { source: "host" as const, applied: true, observedAt: NOW - 1_000, expiresAt: NOW + 5_000 };
    const approval = { ...baseApproval, watermark } as unknown as typeof baseApproval;
    const source = { getSnapshot: () => approval, subscribe: approvalSource.subscribe };
    const services = createLiveSurfaceProvider({ session, approval: source });
    const snapshot = services.getSnapshot();
    assert.ok(snapshot);
    assert.equal(selectSessionServices(session, snapshot), snapshot);
    const surface = snapshot.surface!;
    assert.equal(surface.screen, session.screen);
    assert.equal(surface.display, session.displays[0]);
    assert.equal(surface.displayIndex, 0);
    assert.equal(surface.minimap?.getSnapshot(), minimapSnapshot);
    assert.equal(surface.region?.getSnapshot(), regionSnapshot);
    assert.deepEqual(surface.watermark, watermark);
    assert.notEqual(surface.watermark, watermark);
    assert.deepEqual(selectLiveSurface(session, surface, NOW), {
      minimap: surface.minimap, region: surface.region, watermark: "applied", expiresAt: NOW + 5_000,
    });
    services.dispose();
  });

  it("does not invent providers or watermark evidence", () => {
    const { session, baseApproval, approvalSource, minimap } = setup();
    minimap.set(undefined);
    const approval = { ...baseApproval, watermark: { source: "client", applied: true, observedAt: NOW, expiresAt: NOW + 1_000 } };
    const source = { getSnapshot: () => approval as never, subscribe: approvalSource.subscribe };
    const services = createLiveSurfaceProvider({ session, approval: source });
    const surface = services.getSnapshot()?.surface;
    assert.ok(surface);
    assert.equal(surface.watermark, undefined);
    assert.equal(surface.minimap?.getSnapshot(), undefined);
    assert.equal(selectLiveSurface(session, surface, NOW)?.watermark, "unknown");
    services.dispose();

    const bare = setup();
    const bareApproval = { ...bare.baseApproval } as Record<string, unknown>;
    delete bareApproval.minimap;
    delete bareApproval.region;
    const bareSource = {
      getSnapshot: () => bareApproval as never,
      subscribe: bare.approvalSource.subscribe,
    };
    const bareServices = createLiveSurfaceProvider({ session: bare.session, approval: bareSource });
    const bareSurface = bareServices.getSnapshot()?.surface;
    assert.ok(bareSurface);
    assert.equal(bareSurface.minimap, undefined);
    assert.equal(bareSurface.region, undefined);
    bareServices.dispose();
  });

  it("revokes on approval invalidation and notifies listeners", () => {
    const { session, approvalSource, setApproval } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    let servicesCalls = 0;
    let wrapperCalls = 0;
    services.subscribe(() => { servicesCalls++; });
    const surface = services.getSnapshot()!.surface!;
    const oldMinimap = surface.minimap!;
    const oldRegion = surface.region!;
    oldMinimap.subscribe(() => { wrapperCalls++; });
    oldRegion.subscribe(() => { wrapperCalls++; });
    assert.ok(oldMinimap.getSnapshot());
    setApproval(null);
    assert.equal(services.getSnapshot(), null);
    assert.equal(servicesCalls, 1);
    assert.equal(wrapperCalls, 2);
    assert.equal(oldMinimap.getSnapshot(), undefined);
    assert.equal(oldRegion.getSnapshot(), undefined);
    services.dispose();
    assert.equal(services.getSnapshot(), null);
    assert.equal(servicesCalls, 2);
  });

  it("revokes when canvas identity or the bound grant changes", () => {
    const { session, baseApproval, approvalSource, setApproval } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    const first = services.getSnapshot()!;
    const oldMinimap = first.surface!.minimap!;
    let calls = 0;
    services.subscribe(() => { calls++; });
    const nextCanvas = { id: "canvas-2" };
    setApproval({ ...baseApproval, canvas: nextCanvas, grant: capability(nextCanvas) });
    const second = services.getSnapshot()!;
    assert.notEqual(second, first);
    assert.equal(calls, 1);
    assert.equal(oldMinimap.getSnapshot(), undefined);
    assert.notEqual(second.surface!.minimap, oldMinimap);
    assert.equal(second.surface!.minimap?.getSnapshot(), undefined);
    assert.equal(second.surface!.region?.getSnapshot(), undefined);

    const grant = capability(nextCanvas);
    setApproval({ ...baseApproval, canvas: nextCanvas, grant });
    const third = services.getSnapshot()!;
    assert.notEqual(third, second);
    invalidateCaptureCapability(grant);
    assert.equal(services.getSnapshot(), null);
    services.dispose();
  });

  it("withdraws on session lifecycle and connection changes", () => {
    const { session, baseApproval, approvalSource, setApproval, minimap, region, minimapSnapshot, regionSnapshot } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    let calls = 0;
    services.subscribe(() => { calls++; });
    const oldMinimap = services.getSnapshot()!.surface!.minimap!;
    session.state = "reconnecting";
    session.emit();
    assert.equal(services.getSnapshot(), null);
    assert.equal(oldMinimap.getSnapshot(), undefined);
    const before = calls;

    session.state = "live";
    session.qualityConnection = 2;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    assert.equal(calls, before);
    minimap.set({ ...(minimapSnapshot as object), epoch: 2 });
    assert.equal(services.getSnapshot(), null);
    setApproval({ ...baseApproval });
    const changed = services.getSnapshot();
    assert.ok(changed);
    assert.ok(calls > before);
    assert.equal(changed.qualityConnection, 2);
    assert.ok(changed.surface?.minimap?.getSnapshot());

    session.transportEpoch = 8;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    region.set({ ...(regionSnapshot as object), epoch: 2, transportEpoch: 8 });
    assert.equal(services.getSnapshot(), null);
    setApproval({ ...baseApproval });
    const reconnected = services.getSnapshot();
    assert.ok(reconnected);
    assert.equal(reconnected.transportEpoch, 8);
    assert.ok(reconnected.surface?.region?.getSnapshot());
    session.viewOnly = true;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    services.dispose();
  });

  it("pins connection and transport per approval and rejects stale approvals until replaced", () => {
    const { session, baseApproval, approvalSource, setApproval, minimap, region, minimapSnapshot, regionSnapshot } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    assert.equal(services.getSnapshot()?.qualityConnection, 1);
    assert.equal(services.getSnapshot()?.transportEpoch, 7);

    session.qualityConnection = 2;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    assert.equal(services.getSnapshot(), null);
    session.qualityConnection = 1;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    setApproval(baseApproval);
    assert.equal(services.getSnapshot(), null);

    minimap.set({ ...(minimapSnapshot as object), epoch: 2 });
    session.qualityConnection = 2;
    session.emit();
    setApproval({ ...baseApproval });
    assert.deepEqual(services.getSnapshot()?.surface?.minimap?.getSnapshot(), { ...(minimapSnapshot as object), epoch: 2 });

    session.transportEpoch = 8;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    region.set({ ...(regionSnapshot as object), epoch: 2, transportEpoch: 8 });
    assert.equal(services.getSnapshot(), null);
    setApproval({ ...baseApproval });
    const reconnected = services.getSnapshot();
    assert.ok(reconnected);
    assert.equal(reconnected.transportEpoch, 8);
    assert.deepEqual(reconnected.surface?.region?.getSnapshot(), { ...(regionSnapshot as object), epoch: 2, transportEpoch: 8 });

    session.transportEpoch = 7;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    setApproval(baseApproval);
    assert.equal(services.getSnapshot(), null);
    setApproval({ ...baseApproval });
    const rebound = services.getSnapshot();
    assert.ok(rebound);
    assert.equal(rebound.qualityConnection, 2);
    assert.equal(rebound.transportEpoch, 7);
    services.dispose();
  });

  it("drains reentrant approval revocation requested by a services listener", () => {
    const { session, baseApproval, approvalSource, setApproval } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    const seen: (number | null)[] = [];
    let reentered = false;
    let freshWrapperRevoked = 0;
    services.subscribe(() => {
      const snapshot = services.getSnapshot();
      seen.push(snapshot ? (snapshot.qualityConnection as number) : null);
      snapshot?.surface?.minimap?.getSnapshot();
      if (snapshot && !reentered) {
        reentered = true;
        snapshot.surface?.minimap?.subscribe(() => { freshWrapperRevoked++; });
        setApproval(null);
      }
    });
    assert.ok(services.getSnapshot());
    setApproval({ ...baseApproval });
    assert.equal(reentered, true);
    assert.deepEqual(seen, [1, null]);
    assert.equal(services.getSnapshot(), null);
    assert.equal(freshWrapperRevoked, 1);
    services.dispose();
  });

  it("delivers revocation when a slot listener revokes during refresh", () => {
    const { session, approvalSource, setApproval, minimap, minimapSnapshot } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    let revoked = 0;
    let wrapperCalls = 0;
    services.subscribe(() => {
      if (services.getSnapshot() === null) revoked++;
    });
    const wrapper = services.getSnapshot()!.surface!.minimap!;
    wrapper.subscribe(() => {
      wrapperCalls++;
      assert.equal(wrapper.getSnapshot(), undefined);
      setApproval(null);
    });
    const otherCanvas = { id: "canvas-4" };
    minimap.set({
      ...(minimapSnapshot as object), canvas: otherCanvas,
      approval: { sessionId: "s1", surfaceId: "surface-1", capability: capability(otherCanvas) },
    });
    assert.equal(services.getSnapshot(), null);
    assert.equal(revoked, 1);
    assert.equal(wrapperCalls, 2);
    services.dispose();
  });

  it("revokes screen, display and provider canvas changes", () => {
    const { session, baseApproval, approvalSource, setApproval, minimap, minimapSnapshot } = setup();
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    const oldScreen = session.screen;
    session.screen = { id: "screen-2" };
    session.emit();
    assert.equal(services.getSnapshot(), null);
    session.screen = oldScreen;
    session.emit();
    assert.ok(services.getSnapshot());

    const display = { id: "display-2" };
    session.displays = [display];
    session.emit();
    assert.equal(services.getSnapshot(), null);
    setApproval({ ...baseApproval, display });
    assert.ok(services.getSnapshot());

    const oldWrapper = services.getSnapshot()!.surface!.minimap!;
    let revoked = 0;
    oldWrapper.subscribe(() => { revoked++; });
    const otherCanvas = { id: "canvas-3" };
    minimap.set({
      ...(minimapSnapshot as object), canvas: otherCanvas,
      approval: { sessionId: "s1", surfaceId: "surface-1", capability: capability(otherCanvas) },
    });
    assert.equal(revoked, 1);
    assert.equal(oldWrapper.getSnapshot(), undefined);
    minimap.set(minimapSnapshot);
    assert.equal(revoked, 2);
    assert.equal(oldWrapper.getSnapshot(), minimapSnapshot);
    assert.equal(services.getSnapshot()?.surface?.minimap, oldWrapper);
    services.dispose();
  });

  it("rejects malformed approval sources and provider snapshots", () => {
    const { session } = setup();
    assert.throws(() => createLiveSurfaceProvider({
      session, approval: { getSnapshot: () => null } as never,
    }), /Missing trusted live surface approval source/);

    const bad = setup();
    bad.minimap.set({ ...(bad.minimapSnapshot as object), canvas: { id: "other" } });
    bad.region.set({ ...(bad.regionSnapshot as object), enabled: false });
    const services = createLiveSurfaceProvider({ session: bad.session, approval: bad.approvalSource });
    const surface = services.getSnapshot()?.surface;
    assert.ok(surface);
    assert.equal(surface.minimap?.getSnapshot(), undefined);
    assert.equal(surface.region?.getSnapshot(), undefined);
    bad.minimap.set({ ...(bad.minimapSnapshot as object), session: createSession() });
    assert.equal(services.getSnapshot()?.surface?.minimap?.getSnapshot(), undefined);
    services.dispose();
  });

  it("binds the exact surfaceEpoch token and rejects stale approvals across screen round trips", () => {
    const { session, baseApproval, approvalSource, setApproval } = setup();
    const tokenA = { id: "epoch-a" };
    const tokenB = { id: "epoch-b" };
    session.surfaceEpoch = tokenA;
    const withToken = (token: object | undefined) => ({ ...baseApproval, surfaceEpoch: token });
    setApproval(withToken(tokenA) as never);
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    const snapshot = services.getSnapshot();
    assert.ok(snapshot);
    assert.equal(snapshot.surface?.surfaceEpoch, tokenA);

    setApproval(withToken(tokenB) as never);
    assert.equal(services.getSnapshot(), null);
    setApproval(withToken(undefined) as never);
    assert.equal(services.getSnapshot(), null);

    setApproval(withToken(tokenA) as never);
    assert.ok(services.getSnapshot());
    const oldScreen = session.screen;
    session.surfaceEpoch = tokenB;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    session.screen = { id: "screen-2" };
    session.emit();
    session.screen = oldScreen;
    session.emit();
    assert.equal(services.getSnapshot(), null);
    setApproval(withToken(tokenB) as never);
    assert.equal(services.getSnapshot()?.surface?.surfaceEpoch, tokenB);
    services.dispose();

    const onlyApproval = setup();
    const token = { id: "epoch-c" };
    const source = {
      getSnapshot: () => ({ ...onlyApproval.baseApproval, surfaceEpoch: token }),
      subscribe: onlyApproval.approvalSource.subscribe,
    };
    const absent = createLiveSurfaceProvider({ session: onlyApproval.session, approval: source });
    assert.equal(absent.getSnapshot(), null);
    absent.dispose();
  });

  it("requires child grants to share the parent grant surfaceId", () => {
    const { session, approvalSource, minimap, minimapSnapshot, region, regionSnapshot, canvas } = setup();
    minimap.set({
      ...(minimapSnapshot as object),
      approval: { sessionId: "s1", surfaceId: "surface-1", capability: capability(canvas, "s1", "surface-2") },
    });
    region.set({ ...(regionSnapshot as object), capability: capability(canvas, "s1", "surface-2") });
    const services = createLiveSurfaceProvider({ session, approval: approvalSource });
    const surface = services.getSnapshot()?.surface;
    assert.ok(surface);
    assert.equal(surface.minimap?.getSnapshot(), undefined);
    assert.equal(surface.region?.getSnapshot(), undefined);
    minimap.set(minimapSnapshot);
    region.set(regionSnapshot);
    assert.equal(services.getSnapshot()?.surface?.minimap?.getSnapshot(), minimapSnapshot);
    assert.equal(services.getSnapshot()?.surface?.region?.getSnapshot(), regionSnapshot);
    services.dispose();
  });
});
