import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import { CanvasHost } from "../../src/components/SessionView";
import { createSyntheticCaptureCapability } from "../../src/lib/capture-access";
import { setLang } from "../../src/lib/i18n";
import { localToolPreferences } from "../../src/lib/local-tool-preferences";
import { store } from "../../src/lib/store";

const root = createRoot(document.getElementById("root"));
const providerListeners = new Set();
let snapshot;
const provider = {
  getSnapshot: () => snapshot,
  subscribe(changed) {
    providerListeners.add(changed);
    return () => providerListeners.delete(changed);
  },
};

function generatedCanvas() {
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#244488";
  ctx.fillRect(0, 0, 960, 540);
  return canvas;
}

function generatedSession() {
  const canvas = generatedCanvas();
  const screen = document.createElement("div");
  screen.append(canvas);
  const listeners = new Set();
  return {
    kind: "desktop", id: "shared-id", state: "live", qualityConnection: 7,
    scaleMode: "native", zoom: 2, screen, canvas,
    attach: (host) => host.append(screen),
    detach: () => screen.remove(),
    subscribe(changed) {
      listeners.add(changed);
      return () => listeners.delete(changed);
    },
    emit() { for (const changed of [...listeners]) changed(); },
    setInteractive() {}, focus() {}, setVisible() {}, setForeground() {},
  };
}

let s = generatedSession();
store.add(s);
let interactive = true;
let supplied = true;
let policy;
let draws = 0;
let subscribers = 0;
let lastFrame;
const drawImage = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (image, ...args) {
  if (image !== s.canvas || !this.canvas.classList.contains("rete-viewport-minimap-frame")) {
    throw new Error("Unexpected minimap source");
  }
  draws++;
  lastFrame = this.canvas;
  return drawImage.call(this, image, ...args);
};

function publish(entry) {
  snapshot = entry;
  for (const changed of [...providerListeners]) changed();
}

function approve() {
  const canvas = s.canvas;
  const scope = { sessionId: s.id, surfaceId: "shared-surface", grantId: "explicit" };
  const listeners = new Set();
  policy = { state: {
    active: true, scope, canvas, captureConsent: "allow",
    captureModule: "allow", copyModule: "allow", copyPolicy: "allow", protection: "clear",
  }, listeners };
  const currentPolicy = policy;
  const capability = createSyntheticCaptureCapability({
    scope, canvas, current: () => currentPolicy.state,
    subscribe(changed) {
      listeners.add(changed);
      subscribers++;
      return () => { if (listeners.delete(changed)) subscribers--; };
    },
  });
  publish({ session: s, screen: s.screen, epoch: s.qualityConnection, canvas,
    approval: { sessionId: scope.sessionId, surfaceId: scope.surfaceId, capability } });
}

function render() {
  flushSync(() => root.render(createElement(CanvasHost, { s, interactive, minimapApproval: supplied ? provider : undefined })));
}

function inspect() {
  const canvas = document.querySelector(".rete-viewport-minimap-frame");
  const visible = !!canvas && !canvas.hidden && canvas.width > 0 && canvas.height > 0;
  const host = document.querySelector(".canvas-host");
  return {
    draws, subscribers, visible,
    cleared: !lastFrame || (lastFrame.hidden && lastFrame.width === 0 && lastFrame.height === 0),
    location: !!document.querySelector(".rete-viewport-minimap-window"),
    attached: s.screen.parentElement === host,
    scroll: host ? [host.scrollLeft, host.scrollTop] : [0, 0],
    pixel: visible ? Array.from(canvas.getContext("2d").getImageData(0, 0, 1, 1).data) : null,
  };
}

window.minimapHost = {
  inspect,
  act(action) {
    switch (action) {
      case "ko": setLang("ko"); break;
      case "en": setLang("en"); break;
      case "approve": approve(); break;
      case "withdraw": publish(undefined); return inspect();
      case "revoke":
        policy.state = { ...policy.state, captureConsent: "deny" };
        for (const changed of [...policy.listeners]) changed();
        return inspect();
      case "reconnect": s.qualityConnection++; s.emit(); return inspect();
      case "replace-session": {
        const previous = s;
        s = generatedSession();
        s.qualityConnection = previous.qualityConnection;
        // Replace the active object without changing its ID, epoch, or surface ID.
        store.get().sessions.splice(0, 1, s);
        previous.emit();
        break;
      }
      case "replace-source": {
        const next = generatedCanvas();
        s.canvas.replaceWith(next);
        s.canvas = next;
        s.emit();
        return inspect();
      }
      case "enable": localToolPreferences().set("ui.minimap", true); break;
      case "disable": localToolPreferences().set("ui.minimap", false); break;
      case "unzoom": s.zoom = 1; break;
      case "zoom": s.zoom = 2; break;
      case "grid": interactive = false; store.setView("grid"); break;
      case "session": interactive = true; store.setView(s.id); break;
      case "application": s.application = true; break;
      case "desktop": s.application = false; break;
      case "minimize": store.setConsoleHidden(true); break;
      case "restore": store.setConsoleHidden(false); break;
      case "remove-provider": supplied = false; break;
      default: throw new Error("Unknown fixture action");
    }
    render();
    return inspect();
  },
};
