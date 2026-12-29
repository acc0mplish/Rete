import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import type { Codec, QualitySettings } from "../src/lib/api.ts";
import { bestCodec, codecUsable, decoderSupport } from "../src/lib/codec.ts";
import { codecProfile } from "../src/lib/codec-compatibility.ts";
import { ConnectionAttempt } from "../src/lib/connection-attempt.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

function setup() {
  const support = decoderSupport(["av1", "h265", "h264"], []);
  const sandbox = { performance, clearTimeout, bestCodec, codecUsable, store: { get: () => support } };
  const Session = vm.runInNewContext(viewerFitSessionSource() + "\nRemoteSession", sandbox);
  const sent: QualitySettings[] = [];
  let deliver: (event: object) => void;
  const link = {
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
    link, attempt: new ConnectionAttempt(), mode: "desktop", state: "connecting", sid: null,
    input: { mode: "normal" },
    settings: { codec: "av1", fps: 60, bitrateKbps: 8000, maxShort: 0, adaptive: false },
    videoMode: "active", cursorSlots: new Map(), dismissedTips: new Set(),
    resetVirtualDisplays: noop, syncGamepads: noop, wantedView: () => [], placeCanvases: noop,
    restorePendingMonitorWindows: noop, updateView: noop, applySyncState: noop, syncAudio: noop,
    syncVirtualDisplay: noop, emit: noop, setShown: noop, layout: noop, reconcileViewerFit: noop,
    updateNative: noop,
  });
  const hello = (codecs: Codec[]) => deliver({ type: "hello", platform: "windows", displays: [], codecs });
  const profile = () => codecProfile(session.settings.codec, support.decoders, session.qualityEvidence);
  return { session, sent, hello, profile };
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
    session.updateSettings({ ...session.settings, fps: 30 });
    assert.equal(profile().selected, "av1");
    session.updateSettings({ ...session.settings, bitrateKbps: 6000 });
    if (preset) session.applyQualityPreset({ ...session.settings, fps: 24 });
    assert.equal(session.settings.codec, "h265");
    assert.equal(profile().selected, "av1");
    const before = sent.length;
    let notified: Codec | undefined;
    session.emit = () => { notified = profile().selected; };
    session.updateSettings({ ...session.settings, codec: "h265" }, "codec");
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
  const { session, hello, profile } = setup();
  await session.start();
  hello(["h265", "h264"]);
  hello(["h264"]);
  assert.equal(profile().selected, "av1");
  assert.equal(profile().requested, "h264");
  session.sid = null;
  await session.start();
  assert.equal(profile().selected, "h264");
  assert.equal(profile().requestReason, "selectedRequested");
});
