import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { QualityPanel } from "../../src/components/QualityPanel.tsx";
import { setLang } from "../../src/lib/i18n.ts";
import { RemoteSession } from "../../src/lib/session.ts";
import { store } from "../../src/lib/store.ts";
import "../../src/styles.css";

const manual = { codec: "h264", fps: 60, bitrateKbps: 5200, maxShort: 1080, adaptive: false };
const code = "352004";
const noop = () => {};
const measurementUs = () => Math.floor(performance.now() * 1000);
let fixture;
let nextSid = 1;

export async function setup(lang) {
  dispose();
  setLang(lang);
  const sid = nextSid++;
  const commands = [];
  let deliver;
  const link = {
    view() {
      return {
        id: sid, addCanvas: noop, setLayout: noop, setSync: noop, requestKeyframe: noop,
        requestFrameSize: noop, setAudio: noop, audioClock: noop, setNativeVideo: noop, dispose: noop,
      };
    },
    async connect(_code, _options, _view, onEvent) {
      deliver = onEvent;
      return { sid, code, hostName: "Synthetic remote", hostOs: "Windows", resume: [], hostKey: "", safety: "" };
    },
    async command(command) {
      commands.push(command);
    },
    async measurementFence() {
      return measurementUs();
    },
  };
  const session = new RemoteSession({ server: "preset-feedback.invalid", link }, code, { ...manual });
  store.setWebDecoders(["h264"]);
  const stage = document.createElement("main");
  const scene = document.createElement("canvas");
  scene.width = 280;
  scene.height = 100;
  scene.setAttribute("aria-label", "Synthetic Korean document and video motion");
  const anchor = document.createElement("div");
  anchor.className = "menu-anchor";
  stage.append(scene, anchor);
  document.body.append(stage);
  const root = createRoot(anchor);
  const saved = [];
  fixture = { root, stage, scene, session, commands, saved, deliver: (event) => deliver(event), frames: 0 };
  fixture.fpsSequence = fixture.rttSequence = 0;
  fixture.fpsIntervalStartUs = null;
  session.setAudioEnabled(false);
  await session.start();
  deliver({
    type: "hello", hostname: "Synthetic remote", os: "Windows", platform: "windows",
    version: "0.0.0", touch: false, actions: [], codecs: ["h264"],
    displays: [], current: 0, shown: [0], maxStreams: 1,
  });
  session.setVisible(true);
  store.add(session);
  session.onSettingsChange = () => saved.push({ ...session.settings });
  flushSync(() => root.render(createElement(QualityPanel, { s: session, onClose: noop })));
  return inspect();
}

export function report(rttMs, direct = true, update = "both", interval = {}) {
  const { scene, deliver } = fixture;
  const context = scene.getContext("2d");
  context.fillStyle = "#fff";
  context.fillRect(0, 0, scene.width, scene.height);
  context.fillStyle = "#222";
  context.font = "16px sans-serif";
  context.fillText("한글 문서 · 화면 공유 품질 비교", 8, 24);
  context.fillStyle = "#3459aa";
  context.fillRect((fixture.frames % 72) * 3, 40, 60, 48);
  if (update === "both" || update === "rate") {
    fixture.frames += 24;
    fixture.fpsSequence += interval.skipSequence ? 2 : 1;
    fixture.fpsIntervalStartUs = measurementUs() - 1_000_000;
  }
  if (update === "both" || update === "pong") fixture.rttSequence++;
  const counters = update === "legacy" ? {} : {
    fpsSequence: fixture.fpsSequence,
    fpsIntervalMs: fixture.fpsSequence ? 1000 : null,
    fpsIntervalStartUs: interval.missingFence ? null : fixture.fpsIntervalStartUs,
    rttSequence: fixture.rttSequence,
  };
  flushSync(() => deliver({
    ...counters,
    type: "stats", fps: interval.fps ?? 24, kbps: interval.kbps ?? 850, rttMs, jitterMs: null, stallPct: 0,
    width: 280, height: 100, frames: fixture.frames, direct,
  }));
}

export function pause(paused) {
  flushSync(() => fixture.session.setVisible(true, paused));
}

export function inspect() {
  const { commands, saved, session } = fixture;
  return {
    current: session.settings, baseline: session.qualityBeforePreset, saved,
    writes: commands.filter(({ cmd }) => cmd === "settings").map(({ settings }) => settings),
  };
}

export function dispose() {
  if (!fixture) return;
  const { root, stage, session } = fixture;
  root.unmount();
  store.remove(session.id);
  stage.remove();
  fixture = undefined;
}
