import assert from "node:assert/strict";
import test from "node:test";
import { createSyntheticCaptureCapability, syntheticCaptureGrant } from "../src/lib/capture-access.ts";
import { watchSessionRegionCapture, type SessionRegionCaptureApproval } from "../src/lib/region-capture-session.ts";

function events() {
  const listeners = new Set<() => void>();
  return {
    size: () => listeners.size,
    emit: () => { for (const changed of [...listeners]) changed(); },
    subscribe: (changed: () => void) => {
      listeners.add(changed);
      return () => { listeners.delete(changed); };
    },
  };
}

function fixture() {
  const records: MutationRecord[] = [];
  const view = Object.assign(new EventTarget(), {
    MutationObserver: class { observe() {} disconnect() {} takeRecords() { return records.splice(0); } },
  });
  const doc = Object.assign(new EventTarget(), { defaultView: view, hidden: false });
  const host = { ownerDocument: doc, isConnected: true };
  const screen = { parentElement: host };
  const canvas = { parentElement: screen, ownerDocument: doc, matches: () => true, width: 16, height: 9 };
  const sessionEvents = events();
  const session = { id: "session", screen, state: "live", qualityConnection: 7, transportEpoch: 1,
    subscribe: sessionEvents.subscribe };
  const sessionObject = session as unknown as SessionRegionCaptureApproval["session"];
  const element = canvas as unknown as HTMLCanvasElement;
  const state = { consoleHidden: false, view: session.id, sessions: [session], parkedTabs: [] };
  const storeEvents = events();
  const store = { get: () => state, subscribe: storeEvents.subscribe };
  const providerEvents = events();
  const sourceEvents = events();
  const settingEvents = events();
  const scope = { sessionId: session.id, surfaceId: "synthetic", grantId: "approved" };
  let enabled = false;
  let lookupError = false;
  let sourceError = false;
  let policy: "allow" | "deny" = "allow";
  let snapshot: SessionRegionCaptureApproval | undefined;
  const provider = {
    getSnapshot() {
      if (lookupError) throw new Error("lookup");
      return snapshot;
    },
    subscribe: providerEvents.subscribe,
  };
  const setting = { get: () => enabled, subscribe: settingEvents.subscribe };
  type Publish = Parameters<typeof watchSessionRegionCapture>[5];
  let editor: Parameters<Publish>[0];
  function start() {
    return watchSessionRegionCapture(sessionObject, host as unknown as HTMLDivElement,
      store as unknown as Parameters<typeof watchSessionRegionCapture>[2], provider, setting, next => { editor = next; });
  }
  let stop = start();

  function allow(patch: Partial<SessionRegionCaptureApproval> = {}) {
    const capability = createSyntheticCaptureCapability({
      scope, canvas: element, subscribe: sourceEvents.subscribe,
      current() {
        if (sourceError) throw new Error("source");
        return { active: true, scope, canvas: element, captureConsent: "allow",
          captureModule: "allow", copyModule: "allow", protection: "clear", copyPolicy: policy };
      },
    });
    snapshot = { enabled: true, session: sessionObject, canvas: element, epoch: 7, transportEpoch: 1,
      capability, clipboard: { prepare: async () => { throw new Error("Unexpected copy"); } }, ...patch };
    providerEvents.emit();
  }

  return {
    allow, state, session, sessionEvents, storeEvents, doc, view, canvas,
    stop() { stop(); },
    remount() { stop(); editor = undefined; stop = start(); },
    setSurfaceEpoch(value: number | undefined, notify = true) {
      (session as unknown as { surfaceEpoch?: number | undefined }).surfaceEpoch = value;
      if (notify) sessionEvents.emit();
    },
    resize(attributeName: "width" | "height", value: number) {
      canvas[attributeName] = value;
      records.push({ type: "attributes", target: element, attributeName, removedNodes: [] } as unknown as MutationRecord);
    },
    enable(value = true) { enabled = value; settingEvents.emit(); },
    editor: () => editor,
    refresh: providerEvents.emit,
    lookupError(value: boolean) { lookupError = value; providerEvents.emit(); },
    sourceError() { sourceError = true; sourceEvents.emit(); },
    deny() { policy = "deny"; sourceEvents.emit(); policy = "allow"; },
    listeners: () => [providerEvents, sourceEvents, settingEvents, sessionEvents, storeEvents]
      .reduce((total, channel) => total + channel.size(), 0),
  };
}

test("queued canvas resets revoke before observer delivery even at original dimensions", () => {
  for (const dimension of ["width", "height"] as const) {
    const f = fixture();
    try {
      f.enable();
      f.allow();
      const capability = f.editor()!.capability;
      const grant = syntheticCaptureGrant(capability)!;
      const initial = f.canvas[dimension];
      if (dimension === "width") f.resize(dimension, initial + 1);
      f.resize(dimension, initial);
      assert.equal(grant.current(), undefined);
      assert.equal(syntheticCaptureGrant(capability), undefined);
      f.refresh();
      assert.equal(f.editor(), undefined);
    } finally { f.stop(); }
  }
});

test("requires explicit setting and exact approved session object, canvas, and epochs", () => {
  const f = fixture();
  try {
    f.allow();
    assert.equal(f.editor(), undefined);
    f.enable();
    assert.ok(f.editor());
    for (const patch of [
      { session: { ...f.session } as unknown as SessionRegionCaptureApproval["session"] },
      { epoch: 8 },
      { transportEpoch: 2 },
      { canvas: { ...f.canvas } as unknown as HTMLCanvasElement },
    ]) {
      f.allow(patch);
      assert.equal(f.editor(), undefined);
      f.allow();
      assert.ok(f.editor());
    }
  } finally {
    f.stop();
    assert.equal(f.listeners(), 0);
  }
});

test("revokes issued capability synchronously and rejects stale approval replay", () => {
  for (const interrupt of [
    (f: ReturnType<typeof fixture>) => f.deny(),
    (f: ReturnType<typeof fixture>) => { f.lookupError(true); f.lookupError(false); },
    (f: ReturnType<typeof fixture>) => f.sourceError(),
    (f: ReturnType<typeof fixture>) => { f.state.view = "home"; f.storeEvents.emit(); f.state.view = f.session.id; },
    (f: ReturnType<typeof fixture>) => { f.session.qualityConnection++; f.sessionEvents.emit(); },
    (f: ReturnType<typeof fixture>) => { f.doc.hidden = true; f.doc.dispatchEvent(new Event("visibilitychange")); f.doc.hidden = false; },
    (f: ReturnType<typeof fixture>) => { f.view.dispatchEvent(new Event("pagehide")); f.view.dispatchEvent(new Event("pageshow")); },
    (f: ReturnType<typeof fixture>) => { f.enable(false); f.enable(true); },
  ]) {
    const f = fixture();
    try {
      f.enable();
      f.allow();
      const capability = f.editor()?.capability;
      assert.ok(capability);
      assert.ok(syntheticCaptureGrant(capability)?.current());
      interrupt(f);
      f.refresh();
      assert.equal(f.editor(), undefined);
      assert.equal(syntheticCaptureGrant(capability), undefined);
    } finally {
      f.stop();
      assert.equal(f.listeners(), 0);
    }
  }
});

test("surface epoch changes synchronously invalidate editor and capability guard and reject stale replay", () => {
  const f = fixture();
  try {
    f.setSurfaceEpoch(1, false);
    f.enable();
    f.allow();
    const capability = f.editor()!.capability;
    const grant = syntheticCaptureGrant(capability)!;
    assert.ok(grant.current());
    f.setSurfaceEpoch(2);
    assert.equal(f.editor(), undefined);
    assert.equal(grant.current(), undefined);
    assert.equal(syntheticCaptureGrant(capability), undefined);
    f.refresh();
    assert.equal(f.editor(), undefined);
    // Returning to the pinned token (A-B-A) must not revive the stale snapshot.
    f.setSurfaceEpoch(1);
    assert.equal(f.editor(), undefined);
    f.refresh();
    assert.equal(f.editor(), undefined);
    f.allow();
    const fresh = f.editor()?.capability;
    assert.ok(fresh);
    assert.ok(syntheticCaptureGrant(fresh)?.current());
  } finally {
    f.stop();
    assert.equal(f.listeners(), 0);
  }
});

test("surface epoch pins survive remount and reject stale approvals after surface or transport changes", () => {
  const f = fixture();
  try {
    f.setSurfaceEpoch(1, false);
    f.enable();
    f.allow();
    assert.ok(f.editor());
    f.stop();
    f.setSurfaceEpoch(2, false);
    f.remount();
    assert.equal(f.editor(), undefined);
    f.refresh();
    assert.equal(f.editor(), undefined);
    f.allow();
    assert.ok(f.editor());

    f.stop();
    f.session.transportEpoch = 2;
    f.setSurfaceEpoch(3, false);
    f.remount();
    assert.equal(f.editor(), undefined);
    f.refresh();
    assert.equal(f.editor(), undefined);
    f.allow({ transportEpoch: 2 });
    assert.ok(f.editor());
  } finally {
    f.stop();
    assert.equal(f.listeners(), 0);
  }
});
