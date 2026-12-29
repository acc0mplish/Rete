import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import { test } from "node:test";
import vm from "node:vm";
import type { Codec, QualitySettings, SessionEvent } from "../src/lib/api.ts";
import { bestCodec, codecUsable, decoderSupport } from "../src/lib/codec.ts";
import { codecProfile } from "../src/lib/codec-compatibility.ts";
import { ConnectionAttempt } from "../src/lib/connection-attempt.ts";
import { FrameRateBoundary } from "../src/lib/frame-rate-boundary.ts";
import { setImmediate as flushFence } from "node:timers/promises";
import { captureFrameRateSample, observeFrameRates } from "../src/lib/frame-rate-summary.ts";
import { resolveMonitorSelection } from "../src/lib/monitor-layout.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

// Exercise the panel's actual callbacks without mounting the desktop store.
function panelButtons(s: unknown) {
  const panel = readFileSync(new URL("../src/components/QualityPanel.tsx", import.meta.url), "utf8");
  const apply = panel.match(/const apply = [\s\S]*?\n  \};/)?.[0];
  const codec = panel.match(/onClick=\{(\(\) => apply\(\{ codec: c \}\))\}/)?.[1];
  const fps = panel.match(/onClick=\{(\(\) => apply\(\{ fps: f \}\))\}/)?.[1];
  assert.ok(apply && codec && fps);
  return vm.runInNewContext(stripTypeScriptTypes(`
    ${apply}
    ({ codec: (c) => (${codec})(), fps: (f) => (${fps})() })
  `), { s, setSelection() {} });
}

function setup(mode: "desktop" | "application" = "desktop") {
  const support = decoderSupport(["av1", "h265", "h264"], []);
  const sandbox = { FrameRateBoundary, performance, clearTimeout, bestCodec, codecUsable, resolveMonitorSelection, store: { get: () => support } };
  const Session = vm.runInNewContext(viewerFitSessionSource() + "\nRemoteSession", sandbox);
  const sent: QualitySettings[] = [];
  let deliver: (event: object) => void;
  const link = {
    clock: 0,
    async measurementFence() { return this.clock; },
    async connect(_code: string, options: { settings: QualitySettings }, _view: unknown, sink: typeof deliver) {
      deliver = sink;
      sent.push(options.settings);
      return { sid: sent.length, hostKey: null };
    },
    async command(command: { cmd: string; settings: QualitySettings }) {
      if (command.cmd === "settings") sent.push(command.settings);
    },
  };
  const noop = () => {};
  const session = Object.assign(Object.create(Session.prototype), {
    link, attempt: new ConnectionAttempt(), mode, state: "connecting", sid: null,
    input: { mode: "normal", reset: noop }, popouts: new Map(),
    invalidateMonitorConnection: noop, stopNative: noop, stopUsbVideo: noop, syncMic: noop, applyCursor: noop,
    settings: { codec: "av1", fps: 60, bitrateKbps: 8000, maxShort: 0, adaptive: false },
    videoMode: "active", cursorSlots: new Map(), dismissedTips: new Set(),
    resetVirtualDisplays: noop, syncGamepads: noop, wantedView: () => [], placeCanvases: noop,
    restorePendingMonitorWindows: noop, updateView: noop, applySyncState: noop, syncAudio: noop,
    syncVirtualDisplay: noop, emit: noop, layout: noop, reconcileViewerFit: noop,
    displays: [], shown: [0], currentDisplay: 0, opening: new Map(), interruptedOpenings: new Set(),
    view: { requestFrameSize: noop, requestKeyframe: noop }, mainVideo: "active",
    frames: [], canvases: [{ remove: noop }], canvasHome: [],
    updateNative: noop,
  });
  const hello = (codecs: Codec[]) => deliver({ type: "hello", platform: "windows", displays: [], current: 0, codecs });
  const profile = () => codecProfile(session.settings.codec, support.decoders, session.qualityEvidence);
  return { session, sent, hello, profile, sink: () => deliver };
}

for (const early of [true, false]) {
  test(`fitCodec retains the original choice with hello ${early ? "before" : "after"} connect resolves`, async () => {
    const { session, sent, hello, profile } = setup();
    const connecting = session.start();
    if (!early) await connecting;
    hello(["h265", "h264"]);
    await connecting;
    assert.deepEqual(sent.map(s => s.codec), ["av1", "h265"]);
    assert.ok(sent.every(s => !("selectedCodec" in s)));
    assert.equal(session.settings.codec, "h265");
    const captured = profile();
    assert.deepEqual([captured.selected, captured.requested, captured.requestReason], ["av1", "h265", "hostMissing"]);
    session.updateSettings({ ...session.settings, fps: 30 });
    hello(["h265", "h264"]);
    assert.equal(profile().selected, "av1");
    session.updateSettings({ ...session.settings, codec: "h264" });
    assert.equal(profile().selected, "h264");
    assert.equal(profile().requestReason, "selectedRequested");
    assert.equal(captured.selected, "av1");
  });
}

for (const preset of [false, true]) {
  test(`explicit H.265 re-selection updates fallback diagnostics with preset active=${preset}`, async () => {
    const { session, sent, hello, profile } = setup();
    await session.start();
    hello(["h265", "h264"]);
    const buttons = panelButtons(session);
    buttons.fps(30);
    assert.equal(session.settings.fps, 30);
    assert.equal(profile().selected, "av1");
    session.updateSettings({ ...session.settings, bitrateKbps: 6000 });
    if (preset) session.applyQualityPreset({ ...session.settings, fps: 24 });
    assert.equal(session.settings.codec, "h265");
    assert.equal(profile().selected, "av1");
    const before = sent.length;
    let notified: Codec | undefined;
    session.emit = () => { notified = profile().selected; };
    buttons.codec("h265");
    assert.equal(notified, "h265");
    assert.equal(profile().requested, "h265");
    assert.equal(profile().requestReason, "selectedRequested");
    if (preset) {
      assert.equal(sent.length, before);
      assert.equal(session.qualityBeforePreset?.fps, 30);
      session.restoreQualityPreset();
      assert.equal(session.settings.fps, 30);
      assert.equal(profile().selected, "h265");
    }
  });
}

test("a new connection starts from current settings after successive automatic fallbacks", async () => {
  const { session, hello, profile, sink } = setup();
  await session.start();
  hello(["h265", "h264"]);
  hello(["h264"]);
  assert.equal(profile().selected, "av1");
  assert.equal(profile().requested, "h264");
  sink()({ type: "closed", reason: { kind: "kicked" }, retry: false });
  assert.equal(session.qualityConnection, null);
  await session.start();
  assert.equal(profile().selected, "h264");
  assert.equal(profile().requestReason, "selectedRequested");
});

test("session stats reject route replays and restart sequences after close and reconnect", async () => {
  const { session, hello, sink } = setup();
  const read = () => ({
    connection: session.qualityConnection, surface: "desktop", target: session.settings.fps,
    evidence: session.qualityEvidence, stats: session.stats, encoder: null,
  });
  const legacy = {
    type: "stats", fps: 47, kbps: 3500, width: 1920, height: 1080, frames: 47,
    direct: false, rttMs: 20, jitterMs: null, stallPct: 0,
  } satisfies Extract<SessionEvent, { type: "stats" }>;
  const report = { ...legacy, fpsSequence: 7, fpsIntervalMs: 1120, rttSequence: 3 };
  const connecting = session.start();
  assert.equal(session.attempt.attempting, true);
  await connecting;
  assert.equal(session.attempt.attempting, false);
  hello(["av1"]);
  const first = session.qualityConnection;
  assert.equal(typeof first, "number");
  const previous = sink();
  previous(report);
  assert.equal(session.stats.fpsSequence, 7);
  let state = captureFrameRateSample(observeFrameRates(null, read()));
  assert.equal(state.saved[0]?.rates.received, 47);
  assert.equal(state.saved[0]?.intervalMs, 1120);
  assert.equal(session.stats.rttSequence, 3);
  previous({ ...report, direct: true });
  state = observeFrameRates(state, read());
  assert.equal(state.current.route, "direct");
  assert.equal(state.current.rates.received, null);
  assert.equal(captureFrameRateSample(state).saved.length, 1);
  previous({ ...report, direct: true, rttSequence: 4, rttMs: 17 });
  state = observeFrameRates(state, read());
  assert.equal(session.stats.rttSequence, 4);
  assert.equal(state.current.intervalMs, null);
  previous({ type: "closed", reason: { kind: "kicked" }, retry: false });
  state = observeFrameRates(state, read());
  assert.equal(state.observation.connection, null);
  assert.equal(state.saved.length, 0);
  await session.start();
  hello(["av1"]);
  assert.ok(session.qualityConnection !== null && session.qualityConnection !== first);
  previous({ ...report, fpsSequence: 8 });
  assert.equal(session.stats.fpsSequence, undefined);
  assert.equal(session.stats.fpsIntervalMs, undefined);
  assert.equal(session.stats.rttSequence, undefined);
  sink()({ type: "encoder", name: "startup", codec: "av1", hardware: true, width: 1920, height: 1080 });
  sink()({ ...report, fpsSequence: 1, fpsIntervalMs: 1000, rttSequence: 1 });
  state = observeFrameRates(state, read());
  assert.equal(state.current.rates.received, 47);
  assert.equal(state.current.intervalMs, 1000);
  sink()(legacy);
  assert.equal(session.stats.fps, 47);
  assert.equal(session.qualityEvidence.receivedFps, 47);
  assert.equal(observeFrameRates(null, read()).current.intervalMs, null);
  assert.equal(observeFrameRates(state, read()).current.intervalMs, null);
});

test("live settings fence rejects queued and mixed reports, then fails closed without an RPC", async () => {
  const { session, hello, sink } = setup();
  await session.start();
  hello(["av1"]);
  Object.assign(session, {
    nativeRect: {}, nativeGeneration: 1, nativePrepared: true, nativeQualityReports: session.qualityReports,
  });
  let sequence = 0;
  const report = (fpsIntervalStartUs?: number) => {
    sink()({
      type: "stats", fps: 29, fpsSequence: ++sequence, fpsIntervalMs: 1000, fpsIntervalStartUs, direct: true,
    });
    session.nativeStatus(1, { state: "stats", presentedFps: 27, decodeMs: 2, fpsIntervalStartUs });
    return [session.qualityEvidence.receivedFps, session.qualityEvidence.presentedFps];
  };
  assert.deepEqual(report(), [29, 27]);
  session.link.clock = 250;
  panelButtons(session).fps(30);
  await flushFence();
  assert.deepEqual(report(100), [null, null]);
  assert.deepEqual(report(200), [null, null]);
  assert.deepEqual(report(), [null, null]);
  assert.deepEqual(report(300), [29, 27]);
  session.nativeStatus(1, { state: "stats", presentedFps: 12, decodeMs: 3, fpsIntervalStartUs: 200 });
  assert.equal(session.qualityEvidence.presentedFps, 27);
  session.link.measurementFence = async () => { throw new Error("unavailable"); };
  panelButtons(session).fps(60);
  await flushFence();
  assert.deepEqual(report(400), [null, null]);
  delete session.link.measurementFence;
  panelButtons(session).fps(30);
  await flushFence();
  assert.deepEqual(report(500), [null, null]);
  assert.equal(session.stats.fps, 29);
  assert.equal(session.metalFps, 27);
  assert.equal(session.state, "live");
});

function panelFrameRateSource() {
  const panel = readFileSync(new URL("../src/components/QualityPanel.tsx", import.meta.url), "utf8");
  const source = panel.match(/function frameRateSource[\s\S]*?\n\}/)?.[0];
  assert.ok(source);
  return vm.runInNewContext(stripTypeScriptTypes(source + "\nframeRateSource"));
}

test("overview drops saved samples when a same-label display changes identity", async () => {
  const { session, sink } = setup();
  await session.start();
  const displays = ["private-left", "private-right"].map((name, index) => ({ index, name, width: 1280, height: 720 }));
  sink()({ type: "hello", platform: "windows", displays, current: 0, shown: [0, 1], maxStreams: 2, codecs: ["av1"] });
  const source = panelFrameRateSource()(session);
  sink()({ type: "stats", fps: 30, width: 1280, height: 720, direct: true, fpsSequence: 1, fpsIntervalMs: 1000 });
  const captured = captureFrameRateSample(observeFrameRates(null, source.read()));
  assert.equal(captured.saved.length, 1);
  assert.doesNotMatch(JSON.stringify(captured.saved), /private-|surface/);
  const replacement = [displays[0], { ...displays[1], index: 42 }];
  sink()({ type: "displays", displays: replacement, current: 0, shown: [0, 1] });
  const changed = observeFrameRates(captured, source.read());
  assert.equal(changed.saved.length, 0);
  assert.equal(changed.current.intervalMs, null);
});

test("remounting the panel cannot replay a previous cap, display, mode or encoder interval", async () => {
  const { session, hello, sink } = setup();
  await session.start();
  hello(["av1"]);
  const mount = panelFrameRateSource();
  const remount = () => observeFrameRates(null, mount(session).read()).current;
  const displays = ["first", "second"].map((name, index) => ({ index, name, width: 1280, height: 720 }));
  const display = (current: number) => sink()({ type: "displays", displays, current, shown: [current] });
  const encoder = (name: string) => sink()({ type: "encoder", name, codec: "av1", hardware: true, width: 1280, height: 720 });
  const report = (fpsSequence: number, direct = false) => sink()({
    type: "stats", fps: 28, width: 1280, height: 720, kbps: 3500, direct, fpsSequence, fpsIntervalMs: 1100,
    fpsIntervalStartUs: fpsSequence * 10,
  });
  const waiting = () => {
    assert.equal(session.qualityEvidence.receivedFps, null);
    assert.equal(session.stats.fpsIntervalMs, null);
    const sample = remount();
    assert.equal(sample.rates.received, null);
    assert.equal(sample.rates.presented, null);
    assert.equal(sample.intervalMs, null);
  };
  session.link.clock = 15;
  panelButtons(session).fps(30);
  display(0);
  encoder("first");
  await flushFence();
  let sequence = 1;
  report(sequence);
  waiting();
  sequence++;
  report(sequence);
  for (const change of [
    () => panelButtons(session).fps(60),
    () => session.applyQualityPreset({ ...session.settings, fps: 24 }),
    () => session.restoreQualityPreset(),
    () => display(1),
    () => encoder("second"),
    () => {
      session.setVisible(false, true);
      waiting();
      report(++sequence);
      session.setVisible(true);
    },
  ]) {
    assert.equal(remount().rates.received, 28);
    session.qualityReports.presentedFps = 25;
    assert.equal(remount().rates.presented, 25);
    change();
    session.link.clock = sequence * 10 + 15;
    await flushFence();
    waiting();
    for (const stale of [sequence, sequence - 1, sequence]) {
      report(stale, true);
      waiting();
      assert.equal(remount().route, "direct");
    }
    report(++sequence);
    waiting();
    report(sequence, true);
    waiting();
    report(++sequence);
    assert.equal(remount().intervalMs, 1100);
  }
  encoder("second");
  assert.equal(remount().rates.received, 28);
  report(sequence, true);
  waiting();
  report(++sequence);
  assert.equal(remount().rates.received, 28);
  session.link.clock = sequence * 10 + 15;
  panelButtons(session).fps(30);
  await flushFence();
  report(sequence + 2);
  assert.equal(remount().rates.received, 28, "a missing mixed report must not delay a clean interval");
});

test("Metal rejects mixed intervals independently of receipt and keeps native health stats", async () => {
  const { session, hello, sink } = setup();
  await session.start();
  hello(["av1"]);
  let watches = 0;
  Object.assign(session, {
    nativeRect: {}, nativeGeneration: 2, nativePrepared: true, nativeReadyAt: performance.now() - 60_000,
    nativeQualityReports: session.qualityReports, watchNative: () => watches++,
  });
  const encoder = (name: string) => sink()({
    type: "encoder", name, codec: "av1", hardware: true, width: 1280, height: 720,
  });
  const present = (generation = 2, decodeMs = 1, fpsIntervalStartUs = session.link.clock + 1) =>
    session.nativeStatus(generation, { state: "stats", presentedFps: 24, decodeMs, fpsIntervalStartUs });
  const sample = () => observeFrameRates(null, {
    connection: session.qualityConnection, surface: "desktop", target: session.settings.fps,
    stats: session.stats, evidence: session.qualityEvidence, encoder: session.encoder,
  }).current;
  encoder("first");
  present();
  assert.equal(sample().rates.presented, 24);
  let fpsSequence = 0;
  const receive = (fpsIntervalStartUs = session.link.clock + 1) => sink()({
    fpsIntervalStartUs,
    type: "stats", fps: 27, width: 1280, height: 720, direct: true, fpsSequence: ++fpsSequence, fpsIntervalMs: 1000,
  });
  receive();
  assert.equal(sample().rates.received, 27);
  for (const change of [
    () => panelButtons(session).fps(30),
    () => session.applyQualityPreset({ ...session.settings, bitrateKbps: 6000 }),
    () => session.restoreQualityPreset(),
    () => encoder("second"),
    () => {
      session.setVisible(false, true);
      present();
      assert.equal(sample().rates.presented, null);
      session.setVisible(true);
    },
  ]) {
    session.link.clock += 10;
    change();
    await flushFence();
    assert.equal(sample().rates.presented, null);
    session.nativeFailures = 2;
    const before = watches;
    present(1);
    present(2, 7, session.link.clock - 1);
    assert.equal(watches, before + 1);
    assert.equal(session.nativeFailures, 0);
    assert.equal(session.decodeMs, 7);
    assert.equal(session.metalFps, 24);
    assert.equal(sample().codec, "av1");
    receive(session.link.clock);
    assert.equal(sample().rates.received, null);
    receive();
    assert.equal(sample().rates.received, 27);
    assert.equal(sample().rates.presented, null);
    session.updateSettings({ ...session.settings });
    encoder(session.encoder.name);
    present();
    assert.equal(sample().rates.presented, 24);
  }
});

test("application stream replacement and minimize consume stale intervals across remounts", async () => {
  const { session, hello, sink } = setup("application");
  await session.start();
  hello(["av1"]);
  const windows = [{ id: 12, width: 800, height: 600 }];
  const app = (state: string, firstSeq: number) => sink()({ type: "applications", state, windows, firstSeq });
  const stats = (fpsSequence: number) => sink()({
    type: "stats", fps: 25, fpsIntervalMs: 1010, fpsSequence, width: 800, height: 600, direct: true,
    fpsIntervalStartUs: fpsSequence * 10,
  });
  const remount = () => observeFrameRates(null, {
    connection: session.qualityConnection, surface: "app", target: session.settings.fps,
    evidence: session.qualityEvidence, stats: session.stats, encoder: null,
  }).current.intervalMs;
  app("choose", 0);
  session.link.clock = 15;
  session.selectApplication(12, false);
  await flushFence();
  assert.equal(session.rateBoundary.accepts(10), false);
  assert.equal(session.rateBoundary.accepts(16), true);
  session.link.clock = 18;
  app("active", 10);
  await flushFence();
  stats(1);
  assert.equal(session.qualityEvidence.receivedFps, null);
  assert.equal(remount(), null);
  assert.equal(session.rateBoundary.accepts(16), false);
  stats(2);
  assert.equal(remount(), 1010);
  session.link.clock = 35;
  app("active", 20);
  await flushFence();
  assert.equal(remount(), null);
  stats(2);
  assert.equal(remount(), null);
  stats(3);
  assert.equal(remount(), null);
  stats(4);
  assert.equal(remount(), 1010);
  app("minimized", 20);
  stats(5);
  assert.equal(remount(), null);
  session.link.clock = 65;
  app("active", 20);
  await flushFence();
  stats(5);
  assert.equal(remount(), null);
  stats(6);
  assert.equal(remount(), null);
  stats(7);
  assert.equal(remount(), 1010);
});
