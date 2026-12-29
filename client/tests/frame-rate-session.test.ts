import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import { setImmediate as flushFence } from "node:timers/promises";
import { FrameRateBoundary } from "../src/lib/frame-rate-boundary.ts";
import { observeFrameRates } from "../src/lib/frame-rate-summary.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

for (const restore of [false, true]) {
  test(`delayed popout attachment starts a new FPS interval exclusion (restore=${restore})`, async () => {
    const noop = () => {};
    const popup = { win: { closed: false }, focus: noop, close: noop, onReady: noop };
    const Session = vm.runInNewContext(viewerFitSessionSource() + "\nRemoteSession", {
      FrameRateBoundary,
      Popout: { open: () => popup }, api: {}, store: { get: () => ({}) },
    });
    const session = Object.assign(Object.create(Session.prototype), {
      mode: "desktop", state: "live", sid: 1, qualityHello: true, qualityConnectionId: 1,
      videoMode: "active", mainVideo: "active", lastFpsSequence: 0,
      link: { clock: 25, async measurementFence() { return this.clock; } },
      settings: { fps: 60 }, qualityReports: { requestedFps: 60 },
      displays: [{ name: "left" }, { name: "right" }], maxStreams: 2, wanted: () => [0, 1],
      opening: new Map(), popouts: new Map(), automaticOpenings: new WeakSet(), restoreOpenings: new WeakSet(),
      input: { mode: "normal" }, newInput: () => ({ setMode: noop, setRemoteCursorHidden: noop, dispose: noop }),
      releaseAll: noop, placeCanvases: noop, layout: noop, updateView: noop, emit: noop,
      restoreMonitorWindow: noop, reconcileViewerFit: noop,
    });
    const report = (fpsSequence: number, direct = false) => session.onEvent({
      type: "stats", fpsSequence, fpsIntervalMs: 1000, fps: 50, width: 1280, height: 720, direct,
      fpsIntervalStartUs: fpsSequence * 10,
    });
    const read = () => observeFrameRates(null, {
      connection: session.qualityConnection, surface: String(session.isPopped(1)), target: 60,
      stats: session.stats, evidence: session.qualityEvidence, encoder: null,
    }).current.rates.received;
    Object.assign(session, {
      nativeRect: {}, nativeGeneration: 1, nativePrepared: true, nativeQualityReports: session.qualityReports,
    });
    const present = (expected: number | null, fpsIntervalStartUs: number, presentedFps = 48) => {
      session.nativeStatus(1, { state: "stats", presentedFps, decodeMs: 2, fpsIntervalStartUs });
      assert.equal(session.qualityEvidence.presentedFps, expected);
    };

    report(1);
    present(48, 10);
    assert.equal(read(), 50);
    assert.equal(session.popOut(1, restore ? { placement: null, revision: 1, automatic: true } : undefined), true);
    assert.equal(read(), null);
    await flushFence();
    report(2);
    present(null, 20);
    present(48, 30);
    assert.equal(read(), null);
    report(3);
    assert.equal(read(), 50);
    if (restore) report(2, true);
    session.link.clock = 55;
    popup.onReady();
    await flushFence();
    assert.equal(session.popouts.get("right").popout, popup);
    present(null, 40);
    present(null, 50);
    assert.equal(read(), null);
    for (const sequence of [3, 4, 4, 2, 5]) {
      report(sequence, true);
      assert.equal(read(), null);
      assert.equal(session.stats.fps, 50);
      assert.equal(session.stats.direct, true);
    }
    report(6);
    present(48, 60);
    present(48, 40, 12);
    assert.equal(read(), 50);
    popup.onReady();
    present(48, 61);
    assert.equal(read(), 50);
    session.link.clock = 75;
    session.dockDisplay(1);
    await flushFence();
    present(null, 70);
    present(48, 80);
    assert.equal(read(), null);
    report(7);
    assert.equal(read(), null);
    report(8);
    assert.equal(read(), 50);
  });
}
