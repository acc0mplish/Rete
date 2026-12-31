import { describe, it } from "node:test";
import assert from "node:assert/strict";
import { createSyntheticCaptureCapability, invalidateCaptureCapability } from "../src/lib/capture-access.ts";
import { attachSessionSurface } from "../src/lib/session-surface-runtime.ts";
import { selectSessionServices } from "../src/lib/session-services.ts";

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

type SurfaceSnapshot = {
  session: unknown;
  qualityConnection: unknown;
  transportEpoch: unknown;
  surface?: {
    screen?: unknown;
    display?: unknown;
    displayIndex?: number;
    surfaceEpoch?: unknown;
    minimap?: { getSnapshot(): unknown };
    region?: { getSnapshot(): unknown };
  };
};

type SurfaceServices = {
  getSnapshot(): SurfaceSnapshot | null;
  subscribe(listener: () => void): () => void;
};

type RegisteredEntry = { services: SurfaceServices; dispose(): void };

type Registry = {
  entries: { session: unknown; entry: RegisteredEntry }[];
  offCalls: number;
  register(session: unknown, entry: RegisteredEntry): () => void;
};

function createRegistry(): Registry {
  const registry: Registry = {
    entries: [],
    offCalls: 0,
    register(session, entry) {
      registry.entries.push({ session, entry });
      return () => { registry.offCalls++; };
    },
  };
  return registry;
}

function attach(ctx: ReturnType<typeof setup>, registry: Registry) {
  return attachSessionSurface(ctx.session as never, ctx.approvalSource as never, registry.register as never);
}

describe("attachSessionSurface", () => {
  it("registers services exposing the exact approved surface target", () => {
    const ctx = setup();
    const registry = createRegistry();
    const teardown = attach(ctx, registry);
    assert.equal(registry.entries.length, 1);
    assert.equal(registry.entries[0].session, ctx.session);
    const entry = registry.entries[0].entry;
    assert.equal(typeof entry.dispose, "function");
    const snapshot = entry.services.getSnapshot();
    assert.ok(snapshot);
    assert.equal(snapshot.session, ctx.session);
    assert.equal(snapshot.qualityConnection, 1);
    assert.equal(snapshot.transportEpoch, 7);
    assert.equal(selectSessionServices(ctx.session as never, snapshot as never), snapshot);
    assert.equal(snapshot.surface?.screen, ctx.session.screen);
    assert.equal(snapshot.surface?.display, ctx.session.displays[0]);
    assert.equal(snapshot.surface?.displayIndex, 0);
    assert.equal(snapshot.surface?.minimap?.getSnapshot(), ctx.minimapSnapshot);
    assert.equal(snapshot.surface?.region?.getSnapshot(), ctx.regionSnapshot);
    teardown();
  });

  it("does not expose a surface whose grant does not match the approved canvas", () => {
    const ctx = setup();
    ctx.setApproval({ ...ctx.baseApproval, grant: capability({ id: "canvas-other" }) });
    const registry = createRegistry();
    const teardown = attach(ctx, registry);
    assert.equal(registry.entries.length, 1);
    assert.equal(registry.entries[0].entry.services.getSnapshot(), null);
    teardown();
  });

  it("hides the surface when approval is revoked or its grant is invalidated", () => {
    const ctx = setup();
    const registry = createRegistry();
    const teardown = attach(ctx, registry);
    const services = registry.entries[0].entry.services;
    assert.ok(services.getSnapshot()?.surface);
    let notifications = 0;
    services.subscribe(() => { notifications++; });

    ctx.setApproval(null);
    assert.equal(services.getSnapshot(), null);
    assert.ok(notifications >= 1);

    ctx.setApproval({ ...ctx.baseApproval });
    assert.ok(services.getSnapshot()?.surface);

    invalidateCaptureCapability(ctx.grant);
    assert.equal(services.getSnapshot(), null);
    teardown();
  });

  it("hides the surface when the screen epoch changes", () => {
    const ctx = setup();
    const tokenA = { id: "epoch-a" };
    const tokenB = { id: "epoch-b" };
    ctx.session.surfaceEpoch = tokenA;
    const withToken = (token: object | undefined) => ({ ...ctx.baseApproval, surfaceEpoch: token });
    ctx.setApproval(withToken(tokenA));
    const registry = createRegistry();
    const teardown = attach(ctx, registry);
    const services = registry.entries[0].entry.services;
    assert.equal(services.getSnapshot()?.surface?.surfaceEpoch, tokenA);

    ctx.session.surfaceEpoch = tokenB;
    ctx.session.emit();
    assert.equal(services.getSnapshot(), null);

    ctx.setApproval(withToken(tokenA));
    assert.equal(services.getSnapshot(), null);
    ctx.setApproval(withToken(tokenB));
    assert.equal(services.getSnapshot()?.surface?.surfaceEpoch, tokenB);
    ctx.setApproval(withToken(undefined));
    assert.equal(services.getSnapshot(), null);
    teardown();
  });

  it("unregisters and tears down on teardown", () => {
    const ctx = setup();
    const registry = createRegistry();
    const teardown = attach(ctx, registry);
    const entry = registry.entries[0].entry;
    const snapshot = entry.services.getSnapshot();
    assert.ok(snapshot);
    const oldMinimap = snapshot.surface?.minimap;
    assert.ok(oldMinimap);
    let notifications = 0;
    entry.services.subscribe(() => { notifications++; });

    teardown();
    assert.equal(registry.offCalls, 1);
    assert.equal(entry.services.getSnapshot(), null);
    assert.ok(notifications >= 1);
    assert.equal(oldMinimap.getSnapshot(), undefined);

    ctx.setApproval({ ...ctx.baseApproval });
    assert.equal(entry.services.getSnapshot(), null);
  });
});
