import assert from "node:assert/strict";
import { test } from "node:test";
import vm from "node:vm";
import type { Codec, QualitySettings } from "../src/lib/api.ts";
import { bestCodec, codecUsable, decoderSupport } from "../src/lib/codec.ts";
import { colorModeStatus } from "../src/lib/color-mode.ts";
import { ConnectionAttempt } from "../src/lib/connection-attempt.ts";
import { FrameRateBoundary } from "../src/lib/frame-rate-boundary.ts";
import { resolveMonitorSelection } from "../src/lib/monitor-layout.ts";
import { describeWatermarkStatus } from "../src/lib/watermark-status.ts";
import { viewerFitSessionSource } from "./viewer-fit-session.ts";

const displays = [
  { index: 0, name: "private-left", width: 1920, height: 1080 },
  { index: 1, name: "private-right", width: 1920, height: 1080 },
];

function setup() {
  const support = decoderSupport(["av1High", "av1", "h265", "h264"], []);
  const sandbox = {
    FrameRateBoundary, performance, clearTimeout, bestCodec, codecUsable, resolveMonitorSelection,
    store: { get: () => support },
  };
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
    link, attempt: new ConnectionAttempt(), mode: "desktop", state: "connecting", sid: null,
    input: { mode: "normal", reset: noop }, popouts: new Map(),
    invalidateMonitorConnection: noop, stopNative: noop, stopUsbVideo: noop, syncMic: noop, applyCursor: noop,
    settings: { codec: "av1High", fps: 60, bitrateKbps: 8000, maxShort: 0, adaptive: false },
    videoMode: "active", cursorSlots: new Map(), dismissedTips: new Set(),
    resetVirtualDisplays: noop, syncGamepads: noop, wantedView: () => [], placeCanvases: noop,
    restorePendingMonitorWindows: noop, updateView: noop, applySyncState: noop, syncAudio: noop,
    syncVirtualDisplay: noop, emit: noop, layout: noop, reconcileViewerFit: noop,
    displays: [], shown: [0], currentDisplay: 0, opening: new Map(), interruptedOpenings: new Set(),
    view: { requestFrameSize: noop, requestKeyframe: noop }, mainVideo: "active",
    frames: [], canvases: [{ remove: noop }], canvasHome: [],
    updateNative: noop,
  });
  const sink = () => deliver;
  const hello = () => sink()({
    type: "hello", platform: "windows", displays, current: 0, shown: [0], maxStreams: 2, codecs: ["av1High", "av1"],
  });
  const surfaces = (current: number, shown: number[], list = displays) => sink()({
    type: "displays", displays: list, current, shown,
  });
  const encoder = (codec: Codec) => sink()({
    type: "encoder", name: "probe", codec, hardware: true, width: 1920, height: 1080,
  });
  const status = () => colorModeStatus({
    ...session.qualityEvidence,
    selectedCodec: session.settings.codec,
    connection: session.qualityConnection,
    hasDecoder: support.webDecoders.includes("av1High"),
  });
  return { session, sent, hello, surfaces, encoder, status };
}

test("desktop display source changes drop the previous encoder before the rest report", async () => {
  const { session, sent, hello, surfaces, encoder, status } = setup();
  await session.start();
  hello();
  // Host codec capabilities arrive with hello, so the connect request starts at the default "av1"
  // and only the follow-up settings command upgrades to "av1High" once the host offers it.
  assert.deepEqual(sent.map((x) => x.codec), ["av1", "av1High"]);
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: null, host: true, reason: "reportPending",
  });

  encoder("av1High");
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: "av1High", host: true, reason: null,
  });

  // Switching the displayed monitor keeps the request but not the old stream's encoder.
  surfaces(1, [1]);
  assert.equal(session.qualityEvidence.encoderCodec, null);
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: null, host: true, reason: "reportPending",
  });

  // A fallback report belongs to this display only and must not survive the next change.
  encoder("h264");
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: "h264", host: true, reason: "otherEncoder",
  });
  surfaces(0, [0]);
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: null, host: true, reason: "reportPending",
  });

  // Same current/same label but a replacement display identity is still a new source.
  const replacement = [{ ...displays[0], index: 42 }, displays[1]];
  encoder("av1High");
  surfaces(0, [0], replacement);
  assert.equal(session.qualityEvidence.encoderCodec, null);
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: null, host: true, reason: "reportPending",
  });

  // Repeating the identical topology is not a source change and keeps a fresh report.
  encoder("av1High");
  surfaces(0, [0], replacement);
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: "av1High", host: true, reason: null,
  });

  // Changing the shown target set (same current display) also invalidates the report.
  surfaces(0, [0, 1], replacement);
  assert.equal(session.qualityEvidence.encoderCodec, null);
  assert.equal(status().reason, "reportPending");
});

test("reconnect starts with no stale requested or reported color evidence", async () => {
  const { session, hello, encoder, status, surfaces } = setup();
  await session.start();
  hello();
  surfaces(1, [1]);
  encoder("av1High");
  assert.equal(status().reason, null);

  // Closing the live connection suppresses every previous report while disconnected.
  session.onEvent({ type: "closed", reason: { kind: "kicked" }, retry: false });
  assert.equal(session.qualityConnection, null);
  assert.deepEqual(status(), {
    selected: true, requested: null, reported: null, host: null, reason: "connection",
  });

  await session.start();
  assert.deepEqual(status(), {
    selected: true, requested: null, reported: null, host: null, reason: "connection",
  });
  hello();
  assert.equal(session.qualityEvidence.encoderCodec, null);
  assert.deepEqual(status(), {
    selected: true, requested: "av1High", reported: null, host: true, reason: "reportPending",
  });
});

test("watermark preview copy never claims real session protection", () => {
  for (const language of ["en", "ko"] as const) {
    for (const code of ["inactive", "ready", "applied"] as const) {
      const status = describeWatermarkStatus(code, language);
      assert.equal(status.title.includes(language === "en" ? "Synthetic" : "합성"), true);
      assert.equal(status.blocked, false);
    }
  }
});
