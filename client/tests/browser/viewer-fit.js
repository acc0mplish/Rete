import { createElement, useSyncExternalStore } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { ViewerFitControls } from "../../src/components/ViewerFitControls.tsx";
import { RemoteSession } from "../../src/lib/session.ts";
import "../../src/styles.css";

const server = "viewer-fit.invalid";
const code = "352004";
const display = { name: "Synthetic virtual display", index: 0, primary: true, x: 0, y: 0, width: 1920, height: 1080 };
const quality = { codec: "h264", fps: 30, bitrateKbps: 2000, maxShort: 0, adaptive: false };
let nextSid = 1;
let active;
let closed;

function assert(condition, message) {
  if (!condition) throw new Error(message);
}

function Controls({ s, lang }) {
  useSyncExternalStore(s.subscribe, s.getVersion);
  return createElement(ViewerFitControls, { s, lang });
}

export async function setup(lang = "en") {
  assert(!active, "Dispose the previous viewer fixture before setup");
  const sid = nextSid++;
  const commands = [];
  const canvasStreams = new WeakMap();
  let deliver;
  let reportSize;
  const noop = () => {};
  const link = {
    view(canvas, callbacks) {
      reportSize = callbacks.size;
      const addCanvas = (stream, target) => {
        canvasStreams.set(target, stream);
        if (stream === 0) target.dataset.testid = "remote-canvas";
      };
      addCanvas(0, canvas);
      return {
        id: sid, addCanvas, setLayout: noop, setSync: noop, requestKeyframe: noop, requestFrameSize: noop,
        setAudio: noop, audioClock: noop, setNativeVideo: noop, dispose: noop,
      };
    },
    async connect(_code, _options, _view, onEvent) {
      deliver = onEvent;
      return { sid, code, hostName: "Synthetic remote", hostOs: "Windows", resume: [], hostKey: "", safety: "" };
    },
    async command(command) {
      commands.push(command);
    },
  };

  const shell = document.createElement("main");
  shell.lang = lang;
  shell.style.cssText = "position:fixed;inset:0;display:flex;flex-direction:column;min-width:0";
  const controls = document.createElement("div");
  // Opening the preview must not resize the viewport that the approval captures.
  controls.style.cssText = "flex:0 0 37%;min-width:0;overflow:auto";
  const stage = document.createElement("div");
  stage.className = "stage";
  const host = document.createElement("div");
  host.className = "canvas-host";
  stage.append(host);
  shell.append(controls, stage);
  document.body.append(shell);

  const session = new RemoteSession({ server, link }, code, quality);
  const root = createRoot(controls);
  const fixture = { session, root, shell, commands, sid, saved: 0, click: null };
  active = fixture;
  closed = undefined;
  const save = () => { fixture.saved++; };
  session.onConnected = save;
  session.onSettingsChange = save;
  session.onInputSettingsChange = save;
  session.onDisplaySettingsChange = save;
  fixture.displayStatus = (state) => deliver({
    type: "virtualDisplay",
    status: {
      state, width: display.width, height: display.height, scale: 100,
      settings: { width: display.width, height: display.height, scale: 100, follow: false },
    },
  });
  fixture.viewOnly = (on, locked) => deliver({ type: "viewOnly", on, locked });
  host.addEventListener("pointerdown", (event) => {
    const stream = canvasStreams.get(event.target);
    fixture.click = event.isTrusted && stream === 0 ? { stream, start: commands.length } : null;
  }, { capture: true });

  try {
    session.setAudioEnabled(false);
    await session.start();
    deliver({
      type: "hello", hostname: "Synthetic remote", os: "Windows", platform: "windows",
      version: "0.0.0", touch: false, actions: [], codecs: ["h264"],
      displays: [display], current: 0, shown: [0], maxStreams: 1,
    });
    session.attach(host);
    session.setForeground(true);
    session.setInteractive(true);
    session.setScaleMode("native", 1.25, false);
    reportSize(0, display.width, display.height);
    fixture.displayStatus("ready");
    fixture.saved = 0;
    flushSync(() => root.render(createElement(Controls, { s: session, lang })));
  } catch (error) {
    await dispose();
    throw error;
  }
}

export function inspect() {
  const fixture = active ?? closed;
  assert(fixture, "Set up the viewer fixture before inspecting it");
  const { session, shell, commands, saved } = fixture;
  const rect = shell.querySelector('[data-testid="remote-canvas"]')?.getBoundingClientRect();
  return {
    mode: session.scaleMode,
    zoom: session.zoom,
    fitState: session.viewerFitState,
    saved,
    writes: commands.filter(({ cmd }) => cmd === "virtualDisplay" || cmd === "virtualLayout").length,
    ratio: rect?.height > 0 ? rect.width / rect.height : 0,
  };
}

export async function interrupt() {
  assert(active, "Expected a live viewer fixture");
  flushSync(() => active.displayStatus("shared"));
}

export async function setViewOnly(on, locked = false) {
  assert(active, "Expected a live viewer fixture");
  flushSync(() => {
    active.viewOnly(on, locked);
    if (!on && !locked) active.displayStatus("ready");
  });
}

export function checkClick() {
  assert(active?.click, "Expected a new browser click on the main remote canvas");
  const { click, commands, sid } = active;
  active.click = null;
  const edges = [];
  for (const command of commands.slice(click.start)) {
    if (command.cmd !== "input") continue;
    for (const [index, event] of command.events.entries()) {
      if (event.type !== "mouseButton") continue;
      const move = command.events[index - 1];
      assert(command.sid === sid && event.button === "left"
        && click.stream === 0 && move?.type === "mouseMove"
        && (!Object.hasOwn(move, "stream") || move.stream === 0),
        "Expected left-button input on the main stream");
      assert(Math.abs(move.x - 0.25) <= 0.015 && Math.abs(move.y - 0.75) <= 0.015,
        `Unexpected normalized click coordinates: (${move.x}, ${move.y})`);
      edges.push(event.down);
    }
  }
  assert(edges.length === 2 && edges[0] === true && edges[1] === false,
    "Expected one left-button press and release");
  return true;
}

export async function dispose() {
  if (!active) return;
  const fixture = active;
  active = undefined;
  closed = fixture;
  fixture.root.unmount();
  fixture.session.dispose();
  fixture.shell.remove();
}
