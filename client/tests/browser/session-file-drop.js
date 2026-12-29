import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { App } from "../../src/App";
import { setLang } from "../../src/lib/i18n";
import { presetSettings } from "../../src/lib/presets";
import { RemoteSession } from "../../src/lib/session";
import { store } from "../../src/lib/store";
import "../../src/styles.css";
import "../../src/glass.css";
import "../../src/home.css";

const CHUNK = 256 * 1024;
const root = createRoot(document.getElementById("root"));
const lang = document.documentElement.lang;
const listeners = new Set();
const base = {
  enabled: true, platform: "web", sessionEpoch: "synthetic-grant", direction: "upload", route: "direct",
  filePolicy: "allow", directions: { upload: true, download: false },
  negotiated: { independent: true, clipboard: false },
};
const noop = () => {};
let lookups = 0;
let grant;
const binding = {
  getSnapshot() { lookups++; return grant; },
  subscribe(changed) {
    listeners.add(changed);
    return () => listeners.delete(changed);
  },
};

function generatedSession(epoch) {
  const media = {
    setLayout: noop, setNativeVideo: noop, requestKeyframe: noop, requestFrameSize: noop,
    setAudio: noop, setSync: noop, setScreenOutput: noop, dispose: noop,
  };
  const link = {
    transportEpoch: 1, command: async () => {}, view: () => media,
    offerFiles() { throw new Error("Unexpected clipboard transfer"); },
  };
  const session = new RemoteSession({ server: "synthetic", link }, "123456", presetSettings("balanced", "riv"));
  Object.assign(session, {
    id: "synthetic-session", state: "live", sid: 1, audioEnabled: false,
    qualityHello: true, qualityConnectionId: epoch, viewOnlyLocked: false,
  });
  return session;
}

let session = generatedSession(7);
store.add(session);

function publish(next) {
  grant = next;
  for (const changed of [...listeners]) changed();
}

function allow(patch = {}, epoch = session.qualityConnection) {
  publish({ session, epoch, transportEpoch: session.transportEpoch, access: { ...base, ...patch } });
}

function render(supplied) {
  flushSync(() => root.render(createElement(App, supplied ? { browserFileDrop: binding } : {})));
}

let reads = 0;
let interruptAt;
let release;
let delayed;
const arrayBuffer = Blob.prototype.arrayBuffer;
Blob.prototype.arrayBuffer = async function () {
  const index = ++reads;
  const result = await arrayBuffer.call(this);
  if (index === interruptAt) {
    interruptAt = undefined;
    delayed = new Uint8Array(result);
    if (delayed.length !== 7 || !delayed.every(byte => byte === 67)) {
      throw new Error("Unexpected delayed synthetic chunk");
    }
    await new Promise(resolve => { release = resolve; });
  }
  return result;
};

let last;
function dispatch(transfer) {
  const target = document.querySelector('[data-testid="browser-drop-target"]');
  return !target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
}

function drop(size = CHUNK + 7) {
  const transfer = new DataTransfer();
  transfer.items.add(new File([new Uint8Array(size).fill(67)], "synthetic-private-name"));
  last = transfer;
  return dispatch(transfer);
}

function transition(action) {
  switch (action) {
    case "revoke": allow({ enabled: false }); allow(); break;
    case "policy": allow({ filePolicy: "deny" }); allow(); break;
    case "direction": allow({ direction: "download" }); allow(); break;
    case "negotiation": allow({ negotiated: { independent: false, clipboard: true } }); allow(); break;
    case "route": allow({ route: "relay" }); allow(); break;
    case "grant": publish(undefined); allow(); break;
    case "view": store.setView("home"); store.setView(session.id); break;
    case "hidden": store.setConsoleHidden(true); store.setConsoleHidden(false); break;
    case "document":
      Object.defineProperty(document, "hidden", { configurable: true, value: true });
      document.dispatchEvent(new Event("visibilitychange"));
      delete document.hidden;
      document.dispatchEvent(new Event("visibilitychange"));
      break;
    case "view-only":
      session.viewOnlyPending = true; session.emit();
      session.viewOnlyPending = false; session.emit();
      break;
    case "closed":
      session.state = "closed"; session.emit();
      break;
    case "epoch":
      session.qualityConnectionId++;
      session.emit();
      break;
    case "transport":
      session.link.transportEpoch++;
      session.emit();
      break;
    case "replace":
      store.remove(session.id);
      session = generatedSession(7);
      store.add(session);
      break;
    case "unmount": root.unmount(); break;
    default: throw new Error("Unknown transition");
  }
}

function interrupt(action) {
  const resume = release;
  if (!resume) throw new Error("No held synthetic read");
  release = undefined;
  try {
    transition(action);
  } finally {
    resume();
    if (action === "unmount") {
      Blob.prototype.arrayBuffer = arrayBuffer;
      last = undefined;
    }
  }
}

setLang(lang);
allow();
render(false);
window.sessionDropFixture = {
  render, allow, drop, interrupt,
  replay: () => dispatch(last),
  hold() {
    if (interruptAt !== undefined || release || delayed) throw new Error("Previous synthetic read still pending");
    interruptAt = reads + 2;
  },
  held: () => !!release,
  scrubbed() {
    if (release || !delayed?.every(byte => byte === 0)) return false;
    delayed = undefined;
    return true;
  },
  reads: () => reads,
  lookups: () => lookups,
  subscribers: () => listeners.size,
  reconnect() {
    session.state = "live";
    session.qualityConnectionId++;
    session.emit();
    allow();
  },
};
