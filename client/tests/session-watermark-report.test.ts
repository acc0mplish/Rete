import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import vm from "node:vm";
import { selectLiveSurface } from "../src/lib/live-surface.ts";
import { selectSessionServices } from "../src/lib/session-services.ts";
import { createSessionWatermarkProvider } from "../src/lib/session-watermark-provider.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

const NOW = 1_700_000_000_000;
const noop = () => {};

function report(overrides: Record<string, unknown> = {}) {
  return {
    source: "host",
    organization: 1,
    sessionReference: 7,
    display: 0,
    generation: 1,
    frame: 1,
    trace: 12,
    applied: true,
    observedAt: NOW,
    expiresAt: NOW + 10_000,
    proof: "encoderAccepted",
    ...overrides,
  };
}

function sessionHarness() {
  const sandbox: Record<string, unknown> = {
    performance,
    resolveMonitorSelection: () => ({ selected: null, allDetached: false }),
  };
  const Session = vm.runInNewContext(`${viewerFitSessionSource()}\nRemoteSession`, sandbox);
  const first = { index: 0, name: "left", width: 1920, height: 1080, x: 0, y: 0, primary: true };
  const second = { index: 1, name: "right", width: 1920, height: 1080, x: 1920, y: 0, primary: false };
  const session = Object.assign(Object.create(Session.prototype), {
    disposed: false, kind: "desktop", mode: "desktop", state: "live",
    sid: 7, qualityConnectionId: 5, qualityHello: true, link: { transportEpoch: 2 },
    surfaceEpochValue: {}, displays: [first, second], currentDisplay: 0, shown: [0],
    viewOnlyPending: false, viewOnlyLocked: false,
    reconcileViewerFit: noop, syncPopoutInput: noop, clearLiveChat: noop,
    emit() { this.emitted = (this.emitted ?? 0) + 1; },
    invalidateFrameRates: noop, invalidateMonitorConnection: noop,
    stopNative: noop, dropPopout: noop, closeOpeningMonitor: noop,
    placeCanvases: noop, restorePendingMonitorWindows: noop,
    view: { requestFrameSize: noop },
    popouts: new Map(), opening: new Map(), interruptedOpenings: new Set(),
    canvases: [{}, {}], canvasHome: [null, null], sentLayouts: ["", ""],
    allDisplays: false, wantName: "left", initialWebLayoutPending: false,
    maxStreams: 2, monitorLayout: null, extension: undefined, nativeRect: null,
    viewerFrame: true, displayConnection: undefined, monitorConnection: undefined,
  });
  return { session, first, second };
}

function providerSession(overrides: Record<string, unknown> = {}) {
  const screen = { id: "screen" };
  const displays = [{ index: 0, name: "left" }, { index: 1, name: "right" }];
  let evidence: unknown = report();
  const listeners = new Set<() => void>();
  const session = {
    kind: "desktop", mode: "desktop", state: "live",
    viewOnly: false, viewOnlyPending: false, viewOnlyLocked: false,
    closedReason: null, qualityConnection: 5, transportEpoch: 2,
    surfaceEpoch: {}, screen, displays, currentDisplay: 0, shown: [0],
    get hostWatermark() { return evidence; },
    setEvidence(next: unknown) {
      evidence = next;
      for (const listener of [...listeners]) listener();
    },
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    ...overrides,
  };
  return { session, screen, displays };
}

test("watermark session event is parsed, bound to its display, and reset on lifecycle changes", () => {
  const { session, first, second } = sessionHarness();
  assert.equal(session.hostWatermark, null);

  session.onEvent({ type: "watermark", report: report() });
  const evidence = session.hostWatermark;
  assert.ok(evidence);
  assert.equal(evidence.applied, true);
  assert.equal(evidence.observedAt, NOW);
  assert.equal(evidence.expiresAt, NOW + 10_000);
  assert.equal(evidence.organization, 1);
  assert.equal(evidence.trace, 12);
  assert.equal(evidence.proof, "encoderAccepted");
  // The same evidence object is returned so expiry tracking keeps its identity.
  assert.equal(session.hostWatermark, evidence);

  // Malformed or wrong-display reports fail closed instead of keeping stale proof.
  session.onEvent({ type: "watermark", report: report({ display: 1 }) });
  assert.equal(session.hostWatermark, null);
  session.onEvent({ type: "watermark", report: report({ proof: "previewEncoderAccepted" }) });
  assert.equal(session.hostWatermark, null);
  session.onEvent({ type: "watermark", report: report({ applied: true, trace: 0 }) });
  assert.equal(session.hostWatermark, null);
  session.onEvent({ type: "watermark", report: report({ expiresAt: NOW + 15_001 }) });
  assert.equal(session.hostWatermark, null);

  // A valid report is withdrawn by an explicit null report.
  session.onEvent({ type: "watermark", report: report() });
  assert.ok(session.hostWatermark);
  session.onEvent({ type: "watermark", report: null });
  assert.equal(session.hostWatermark, null);

  // Display selection change clears the previous display's evidence.
  session.onEvent({ type: "watermark", report: report() });
  assert.ok(session.hostWatermark);
  session.setShown([first, second], 1, [1]);
  assert.equal(session.hostWatermark, null);
  session.onEvent({ type: "watermark", report: report({ display: 1 }) });
  assert.ok(session.hostWatermark);
  assert.equal(session.hostWatermark?.display, 1);

  // Encoder rebuild clears until the new encoder accepts a frame.
  session.onEvent({ type: "encoder", stream: 0, name: "enc", codec: "h264", hardware: false, width: 1920, height: 1080 });
  assert.equal(session.hostWatermark, null);

  // Reconnect / close resets quality connection and its host evidence.
  session.onEvent({ type: "watermark", report: report({ display: 1 }) });
  assert.ok(session.hostWatermark);
  session.clearQualityConnection();
  assert.equal(session.qualityConnection, null);
  assert.equal(session.hostWatermark, null);

  // Turning view-only also hides host evidence.
  session.qualityConnectionId = 6;
  session.qualityHello = true;
  session.currentDisplay = 0;
  session.shown = [0];
  session.onEvent({ type: "watermark", report: report() });
  assert.ok(session.hostWatermark);
  session.mode = "viewOnly";
  assert.equal(session.hostWatermark, null);
});

test("session watermark provider exposes applied, not-applied and unknown only from a current host report", () => {
  const { session, screen, displays } = providerSession();
  const provider = createSessionWatermarkProvider(session);
  const snapshot = provider.getSnapshot();
  assert.ok(snapshot);
  assert.equal(selectSessionServices(session, snapshot), snapshot);
  assert.equal(snapshot.surface?.screen, screen);
  assert.equal(snapshot.surface?.display, displays[0]);
  // Provider snapshot identity is stable between session notifications.
  assert.equal(provider.getSnapshot(), snapshot);

  const selected = selectLiveSurface(session, snapshot.surface, NOW + 500);
  assert.deepEqual(selected, {
    minimap: undefined, region: undefined, watermark: "applied", expiresAt: NOW + 10_000,
  });
  // Expired evidence becomes unknown at exactly expiresAt.
  assert.deepEqual(selectLiveSurface(session, snapshot.surface, NOW + 10_000), {
    minimap: undefined, region: undefined, watermark: "unknown", expiresAt: null,
  });

  session.setEvidence(report({ applied: false, trace: 0 }));
  const notApplied = provider.getSnapshot();
  assert.notEqual(notApplied, snapshot);
  assert.deepEqual(selectLiveSurface(session, notApplied?.surface, NOW + 1), {
    minimap: undefined, region: undefined, watermark: "inactive", expiresAt: NOW + 10_000,
  });

  // No report, malformed report, or another display all remain unknown.
  for (const next of [
    null,
    undefined,
    report({ proof: "synthetic" }),
    report({ display: 1 }),
    report({ organization: 0 }),
    report({ expiresAt: NOW }),
  ]) {
    session.setEvidence(next);
    const current = provider.getSnapshot();
    assert.ok(current);
    assert.deepEqual(selectLiveSurface(session, current.surface, NOW + 1), {
      minimap: undefined, region: undefined, watermark: "unknown", expiresAt: null,
    });
  }

  // Display switch and reconnect reject stale evidence through the provider.
  session.setEvidence(report());
  assert.equal(selectLiveSurface(session, provider.getSnapshot()?.surface, NOW + 1)?.watermark, "applied");
  session.currentDisplay = 1;
  session.shown = [1];
  const switched = provider.getSnapshot();
  assert.ok(switched);
  assert.equal(switched.surface?.display, displays[1]);
  assert.equal(selectLiveSurface(session, switched.surface, NOW + 1)?.watermark, "unknown");
  session.currentDisplay = 0;
  session.shown = [0];
  session.setEvidence(report());
  session.qualityConnection = 6;
  const reconnected = provider.getSnapshot();
  assert.ok(reconnected);
  assert.equal(selectLiveSurface(session, reconnected.surface, NOW + 1)?.watermark, "applied");

  // Non-live sessions fail closed to no snapshot.
  session.state = "reconnecting";
  assert.equal(provider.getSnapshot(), null);
  session.state = "live";
  session.viewOnlyLocked = true;
  assert.equal(provider.getSnapshot(), null);
});

test("live-surface gating validates host report identity, proof and display", () => {
  const screen = {};
  const display = {};
  const current = { state: "live", screen, currentDisplay: 0, displays: [display], shown: [0] };
  const bound = { screen, display, displayIndex: 0 };
  const evidence = {
    source: "host" as const, applied: true, observedAt: NOW, expiresAt: NOW + 1_000,
    organization: 1, sessionReference: 7, display: 0, generation: 1, frame: 1, trace: 12,
    proof: "encoderAccepted" as const,
  };
  assert.equal(selectLiveSurface(current, { ...bound, watermark: evidence }, NOW)?.watermark, "applied");
  const bad = [
    { ...evidence, display: 1 },
    { ...evidence, proof: "previewEncoderAccepted" },
    { ...evidence, trace: 0 },
    { ...evidence, organization: 0 },
    { ...evidence, sessionReference: undefined },
    { ...evidence, generation: 0 },
    { ...evidence, frame: 0 },
  ];
  for (const watermark of bad) {
    assert.equal(
      selectLiveSurface(current, { ...bound, watermark } as never, NOW)?.watermark,
      "unknown",
      JSON.stringify(watermark),
    );
  }
  assert.equal(selectLiveSurface(current, { ...bound, watermark: { ...evidence, applied: false, trace: 0 } }, NOW)?.watermark, "inactive");
});

test("SessionView displays host watermark status without loading the preview entry", () => {
  const view = readFileSync(new URL("../src/components/SessionView.tsx", import.meta.url), "utf8");
  const consoleSource = readFileSync(new URL("../src/lib/console.ts", import.meta.url), "utf8");
  const provider = readFileSync(new URL("../src/lib/session-watermark-provider.ts", import.meta.url), "utf8");
  assert.match(view, /liveSurfaceCopy\[lang\]\[surfaceStatus\]/);
  assert.match(view, /surfaceStatus: LiveSurfaceStatus \| null = surfaceSource != null \? \(liveSurface\?\.watermark \?\? "unknown"\) : null;/);
  assert.doesNotMatch(view, /WatermarkStatus|watermark-entry/);
  assert.match(consoleSource, /createSessionWatermarkProvider\(session\)/);
  assert.match(provider, /source: "host"/);
  assert.match(provider, /createSessionWatermarkProvider/);
  assert.doesNotMatch(provider, /createSynthetic|SyntheticFixture|preview/i);
});
