import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App";
import { createSyntheticCaptureCapability } from "../../src/lib/capture-access";
import { setLang } from "../../src/lib/i18n";
import { presetSettings } from "../../src/lib/presets";
import { regionCaptureSetting } from "../../src/lib/region-capture-profile";
import { RemoteSession } from "../../src/lib/session";
import { store } from "../../src/lib/store";
import "../../src/styles.css";
import "../../src/glass.css";
import "../../src/home.css";

const root = createRoot(document.getElementById("root"));
const listeners = new Set();
const sourceListeners = new Set();
const noop = () => {};
let snapshot, source, pending, heldPreview;
let lookupError = false;
let lookups = 0;
const commits = [];

function publish(changed = listeners) {
  for (const listener of [...changed]) listener();
}

function subscribe(list, changed) {
  list.add(changed);
  return () => list.delete(changed);
}

const provider = {
  getSnapshot() {
    lookups++;
    if (lookupError) throw new Error("Synthetic trust lookup failed");
    return snapshot;
  },
  subscribe: changed => subscribe(listeners, changed),
};

function makeSession() {
  const media = {
    setLayout: noop, setNativeVideo: noop, requestKeyframe: noop, requestFrameSize: noop,
    setAudio: noop, setSync: noop, setScreenOutput: noop, addCanvas: (_, canvas) => draw(canvas), dispose: noop,
  };
  const link = { transportEpoch: 1, command: async () => {}, view: () => media };
  const session = new RemoteSession({ server: "synthetic", link }, "123456", presetSettings("balanced", "riv"));
  Object.assign(session, {
    id: "synthetic-session", state: "live", sid: 1, audioEnabled: false,
    qualityHello: true, qualityConnectionId: 7, viewOnlyLocked: false,
  });
  const canvas = session.screen.querySelector("canvas.remote-canvas");
  draw(canvas);
  return session;
}

function draw(canvas) {
  canvas.width = 160;
  canvas.height = 80;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#284a68";
  ctx.fillRect(0, 0, canvas.width, canvas.height);
}

let session = makeSession();
store.add(session);

const clipboard = {
  async prepare(signal) {
    if (pending) {
      pending.signal = signal;
      await pending.gate;
    }
    return canvas => {
      const ctx = canvas.getContext("2d");
      const pixels = ctx.getImageData(0, 0, canvas.width, canvas.height).data;
      const annotated = pixels.some((value, index) => value !== [40, 74, 104, 255][index % 4]);
      commits.push({ width: canvas.width, height: canvas.height, annotated });
    };
  },
};

function allow(kind = "valid") {
  const original = session.screen.querySelector("canvas.remote-canvas");
  const canvas = kind === "canvas" ? original.cloneNode() : original;
  const scope = { sessionId: session.id, surfaceId: "synthetic", grantId: "approved" };
  source = {
    active: true, scope, canvas, captureConsent: "allow", captureModule: "allow",
    copyModule: "allow", copyPolicy: kind === "policy" ? "deny" : "allow", protection: "clear",
  };
  const state = source;
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => state, subscribe: changed => subscribe(sourceListeners, changed),
  });
  const epoch = session.qualityConnection + (kind === "epoch" ? 1 : 0);
  snapshot = Object.freeze({ enabled: kind !== "disabled", session, canvas, epoch,
    transportEpoch: session.transportEpoch, capability, clipboard });
  publish();
}

function interrupt(action) {
  switch (action) {
    case "policy": source.copyPolicy = "deny"; publish(sourceListeners); break;
    case "lookup": lookupError = true; publish(); break;
    case "hidden":
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      break;
    case "pagehide": dispatchEvent(new Event("pagehide")); break;
    case "epoch": session.qualityConnectionId++; session.emit(); break;
    case "transport": session.link.transportEpoch++; session.emit(); break;
    case "canvas": session.placeCanvases([0], true); break;
    case "resize-restore": {
      const width = source.canvas.width;
      source.canvas.width = width + 1;
      source.canvas.width = width;
      publish();
      break;
    }
    case "same-height": source.canvas.setAttribute("height", String(source.canvas.height)); break;
    case "view": store.setView("home"); break;
    case "replace":
      store.remove(session.id);
      session = makeSession();
      store.add(session);
      break;
    case "setting": regionCaptureSetting().set(false); break;
    case "disable":
    case "remove":
    case "clear": {
      const key = regionCaptureSetting().key;
      if (localStorage.getItem(key) !== "1") throw new Error("Expected restored setting");
      const send = (key, newValue) => dispatchEvent(new StorageEvent("storage", {
        key, newValue, storageArea: localStorage,
      }));
      send(action === "clear" ? null : key, action === "disable" ? "0" : null);
      send(key, "1");
      if (!regionCaptureSetting().get()) throw new Error("Missing restored setting");
      break;
    }
    default: throw new Error("Unknown transition");
  }
}

function restore() {
  lookupError = false;
  if (document.hasOwnProperty("hidden")) {
    delete document.hidden;
    document.dispatchEvent(new Event("visibilitychange"));
  }
  dispatchEvent(new Event("pageshow"));
  source.copyPolicy = "allow";
  regionCaptureSetting().set(true);
  store.setView(session.id);
  publish();
  publish(sourceListeners);
}

function render(injected) {
  flushSync(() => root.render(createElement(App, injected ? { regionCapture: provider } : {})));
}

setLang(document.documentElement.lang);
render(false);
window.captureSessionFixture = {
  render, allow, interrupt, restore,
  enable: () => regionCaptureSetting().set(true),
  lookups: () => lookups,
  subscribers: () => listeners.size + sourceListeners.size,
  commits: () => commits,
  preparing: () => !!pending?.signal,
  async denyBeforeEvent() {
    const { key } = regionCaptureSetting();
    if (!pending.signal || pending.signal.aborted) throw new Error("Expected pending prepare");
    // Same-document writes let the fixture hold the cross-tab notification.
    localStorage.setItem(key, "0");
    pending.resume();
    pending = undefined;
    await new Promise(resolve => setTimeout(resolve, 0));
    if (regionCaptureSetting().get() || commits.length !== 1) throw new Error("Late capture committed");
    dispatchEvent(new StorageEvent("storage", { key, newValue: "0", storageArea: localStorage }));
  },
  hold() {
    heldPreview = document.querySelector(".rete-region-capture canvas");
    let resume;
    const gate = new Promise(resolve => { resume = resolve; });
    pending = { gate, resume };
  },
  release() {
    const { signal, resume } = pending;
    pending = undefined;
    resume();
    return signal?.aborted === true && heldPreview.hidden && heldPreview.width === 0 && heldPreview.height === 0;
  },
  unmount: () => root.unmount(),
};
