import assert from "node:assert/strict";
import { test } from "node:test";
import {
  createSyntheticCaptureCapability, invalidateCaptureCapability,
  type CaptureCapability, type CaptureScope, type CaptureState,
} from "../src/lib/capture-access.ts";
import { createMinimapApproval } from "../src/lib/minimap-approval.ts";
import { mountMinimapFrame } from "../src/lib/minimap-frame.ts";

const scope: CaptureScope = { sessionId: "session", surfaceId: "surface", grantId: "grant" };

function setup() {
  const draws: unknown[][] = [];
  let mutate: (records: MutationRecord[]) => void = () => {};
  let listener: (() => void) | undefined;
  let subscribeError = false;
  let notifyOnSubscribe = false;
  let releases = 0;
  class Surface { parentNode: unknown = null; width = 960; height = 540; }
  const events = { addEventListener() {}, removeEventListener() {} };
  const doc = {
    ...events, hidden: false, parentNode: null,
    defaultView: {
      ...events, HTMLCanvasElement: Surface,
      MutationObserver: class {
        constructor(callback: typeof mutate) { mutate = callback; }
        observe() {}
        disconnect() {}
        takeRecords() { return []; }
      },
    },
  };
  const host = { isConnected: true, parentNode: doc };
  let source: Surface;
  const screen = {
    ownerDocument: doc, parentElement: host, parentNode: host,
    contains: (node: unknown): boolean => node === source && source.parentNode === screen,
  };
  source = new Surface(); source.parentNode = screen;
  const element = (surface: Surface) => surface as unknown as HTMLCanvasElement;
  const initial = element(source);
  let state: CaptureState = {
    scope, canvas: initial, active: true, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: "allow", protection: "clear",
  };
  const capability = createSyntheticCaptureCapability({
    scope: { ...scope }, canvas: initial, current: () => state,
    subscribe(callback) {
      if (subscribeError) throw new Error("unavailable");
      listener = callback;
      if (notifyOnSubscribe) callback();
      return () => { releases++; if (listener === callback) listener = undefined; };
    },
  });
  const target = {
    ownerDocument: doc, parentNode: host, isConnected: true, hidden: true, width: 0, height: 0,
    getContext: () => ({ drawImage: (...args: unknown[]) => draws.push(args) }),
  };
  const bridge = (sessionId = scope.sessionId, surfaceId = scope.surfaceId, cap = capability) =>
    createMinimapApproval({ sessionId, surfaceId, capability: cap }, screen as unknown as HTMLDivElement);
  return {
    capability, draws, target, initial, screen: screen as unknown as HTMLDivElement,
    bridge,
    mount(cap = bridge()) {
      return mountMinimapFrame(target as unknown as HTMLCanvasElement, host as unknown as HTMLDivElement,
        screen as unknown as HTMLDivElement, scope.sessionId, cap!);
    },
    set(patch: Partial<CaptureState>) { state = { ...state, ...patch }; },
    setWidth(width: number) { source.width = width; },
    notify() { listener?.(); },
    failSubscribe() { subscribeError = true; },
    revokeOnSubscribe() { notifyOnSubscribe = true; },
    releases: () => releases,
    subscribed: () => !!listener,
    otherCanvas() {
      const next = new Surface();
      next.parentNode = host;
      return element(next);
    },
    replaceSurface() {
      const next = new Surface();
      source.parentNode = null;
      source = next;
      next.parentNode = screen;
      state = { ...state, canvas: element(next) };
    },
    removeCanvas() {
      const old = source;
      source = new Surface();
      old.parentNode = null;
      mutate([{ removedNodes: [old] } as unknown as MutationRecord]);
    },
  };
}

test("bridges only a matching session, surface and contained received canvas", () => {
  const f = setup();
  assert.ok(f.bridge());
  assert.equal(f.bridge("other"), undefined);
  assert.equal(f.bridge(scope.sessionId, "other"), undefined);
  assert.equal(f.bridge("", ""), undefined);
  assert.equal(f.bridge(scope.sessionId, scope.surfaceId, {} as CaptureCapability), undefined);
  const foreign = createSyntheticCaptureCapability({
    scope: { ...scope }, canvas: f.otherCanvas(), current: () => undefined, subscribe: () => () => {},
  });
  assert.equal(f.bridge(scope.sessionId, scope.surfaceId, foreign), undefined);
  f.removeCanvas();
  assert.equal(f.bridge(), undefined);
});
test("approved capture draws the named canvas once and denials show no pixels", () => {
  const f = setup();
  f.mount();
  assert.equal(f.draws.length, 1);
  assert.equal(f.draws[0][0], f.initial);
  assert.deepEqual(f.draws[0].slice(1), [0, 0, 144, 81]);
  assert.equal(f.target.hidden, false);
  const denials: Array<[string, (g: ReturnType<typeof setup>) => void]> = [
    ["inactive", (g) => g.set({ active: false })],
    ["session scope", (g) => g.set({ scope: { ...scope, sessionId: "other" } })],
    ["surface scope", (g) => g.set({ scope: { ...scope, surfaceId: "other" } })],
    ["grant scope", (g) => g.set({ scope: { ...scope, grantId: "other" } })],
    ["canvas identity", (g) => g.set({ canvas: g.otherCanvas() })],
    ["consent", (g) => g.set({ captureConsent: "unknown" })],
    ["module", (g) => g.set({ captureModule: "deny" })],
    ["copy module", (g) => g.set({ copyModule: "unknown" })],
    ["policy", (g) => g.set({ copyPolicy: "deny" })],
    ["protection", (g) => g.set({ protection: "unknown" })],
    ["watermark", (g) => g.set({ protection: "watermark" })],
    ["size", (g) => g.setWidth(0)],
  ];
  for (const [name, deny] of denials) {
    const g = setup();
    deny(g);
    g.mount();
    assert.equal(g.draws.length, 0, name);
    assert.deepEqual([g.target.hidden, g.target.width, g.target.height], [true, 0, 0], name);
  }
});
test("revocation, change, replacement and invalidation clear immediately and release", () => {
  const changes: Array<[string, (f: ReturnType<typeof setup>) => void]> = [
    ["consent", (f) => { f.set({ captureConsent: "deny" }); f.notify(); }],
    ["permission change", (f) => { f.notify(); }],
    ["policy", (f) => { f.set({ copyPolicy: "deny" }); f.notify(); }],
    ["protection", (f) => { f.set({ protection: "watermark" }); f.notify(); }],
    ["scope", (f) => { f.set({ scope: { ...scope, grantId: "other" } }); f.notify(); }],
    ["surface replacement", (f) => { f.replaceSurface(); f.notify(); }],
    ["canvas removal", (f) => f.removeCanvas()],
    ["invalidation", (f) => invalidateCaptureCapability(f.capability)],
  ];
  for (const [name, change] of changes) {
    const f = setup();
    const cap = f.bridge()!;
    f.mount(cap);
    assert.equal(f.draws.length, 1, name);
    change(f);
    assert.deepEqual([f.target.hidden, f.target.width, f.target.height], [true, 0, 0], name);
    assert.equal(f.releases(), 1, name);
    assert.equal(f.subscribed(), false, name);
    f.mount(cap);
    assert.equal(f.draws.length, 1, name);
  }
  const cleaned = setup();
  const stop = cleaned.mount();
  stop();
  assert.equal(cleaned.releases(), 1);
  assert.equal(cleaned.subscribed(), false);
});
test("synchronous withdrawal and provider failure cannot display pixels", () => {
  const sync = setup();
  sync.revokeOnSubscribe();
  sync.mount();
  assert.equal(sync.draws.length, 0);
  assert.deepEqual([sync.target.hidden, sync.target.width], [true, 0]);
  assert.equal(sync.releases(), 1);

  const broken = setup();
  broken.failSubscribe();
  broken.mount();
  assert.equal(broken.draws.length, 0);
  assert.deepEqual([broken.target.hidden, broken.target.width], [true, 0]);
  assert.equal(broken.releases(), 0);
});
test("live authority is rechecked at mount and visible presence is not approval", () => {
  const denied = setup();
  const cap = denied.bridge()!;
  denied.set({ captureConsent: "deny" });
  denied.mount(cap);
  assert.equal(denied.draws.length, 0);
  assert.equal(denied.target.hidden, true);

  const allowed = setup();
  allowed.set({ captureConsent: "unknown" });
  const live = allowed.bridge()!;
  allowed.set({ captureConsent: "allow" });
  allowed.mount(live);
  assert.equal(allowed.draws.length, 1);
  assert.equal(allowed.target.hidden, false);
});
