import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import ViewportMinimap from "../../src/components/ViewportMinimap";
import { createSyntheticCaptureCapability, invalidateCaptureCapability } from "../../src/lib/capture-access";
import { setLang } from "../../src/lib/i18n";

const host = document.getElementById("host");
const root = createRoot(document.getElementById("root"));
const hostRef = { current: host };
const scope = { sessionId: "synthetic-session", surfaceId: "synthetic-frame", grantId: "explicit-grant" };
const screen = document.createElement("div");
Object.assign(screen.style, { width: "960px", height: "540px" });
host.append(screen);

function surface() {
  const canvas = document.createElement("canvas");
  canvas.width = 960;
  canvas.height = 540;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#228844";
  ctx.fillRect(0, 0, 960, 540);
  ctx.fillStyle = "#244488";
  ctx.fillRect(0, 0, 480, 540);
  return canvas;
}

let source = surface();
screen.append(source);
let draws = 0;
let listener;
let state;
let capability;
const drawImage = CanvasRenderingContext2D.prototype.drawImage;
CanvasRenderingContext2D.prototype.drawImage = function (image, ...args) {
  if (image !== source || !this.canvas.classList.contains("rete-viewport-minimap-frame")) {
    throw new Error("Unexpected minimap surface");
  }
  draws++;
  return drawImage.call(this, image, ...args);
};

function inspect() {
  const canvas = document.querySelector(".rete-viewport-minimap-frame");
  return {
    draws,
    visible: !!canvas && !canvas.hidden && canvas.width > 0 && canvas.height > 0,
    size: canvas ? [canvas.width, canvas.height] : null,
    location: !!document.querySelector(".rete-viewport-minimap-window"),
    subscribed: !!listener,
    sourceVisible: source.isConnected && source.getBoundingClientRect().width > 0,
  };
}

function notify() {
  listener?.();
  return inspect();
}

function deniedMode(mode) {
  return {
    consent: { captureConsent: "unknown" },
    module: { captureModule: "deny" },
    policy: { copyPolicy: "deny" },
    protection: { protection: "unknown" },
    watermark: { protection: "watermark" },
    inactive: { active: false },
  }[mode] ?? {};
}

window.minimapFixture = {
  show(mode = "approved", language = "en") {
    flushSync(() => root.render(null));
    listener = undefined;
    source = surface();
    screen.replaceChildren(source);
    state = {
      scope: { ...scope }, canvas: source, active: true, captureConsent: "allow",
      captureModule: "allow", copyModule: "allow", copyPolicy: "allow",
      protection: "clear", ...deniedMode(mode),
    };
    capability = createSyntheticCaptureCapability({
      scope: { ...scope }, canvas: source, current: () => state,
      subscribe(callback) {
        listener = callback;
        return () => { if (listener === callback) listener = undefined; };
      },
    });
    let approval = { sessionId: scope.sessionId, surfaceId: scope.surfaceId, capability };
    if (mode === "mismatch-session") approval = { ...approval, sessionId: "other-session" };
    if (mode === "mismatch-surface") approval = { ...approval, surfaceId: "other-frame" };
    if (mode === "empty") approval = undefined;
    if (mode === "foreign") {
      const other = surface();
      const foreign = createSyntheticCaptureCapability({
        scope: { ...scope }, canvas: other, current: () => ({ ...state, canvas: other }),
        subscribe: () => () => {},
      });
      approval = { ...approval, capability: foreign };
    }
    setLang(language);
    flushSync(() => root.render(createElement(ViewportMinimap, {
      hostRef, screen, ...(approval ? { approval } : {}),
    })));
  },
  revokeConsent() { state = { ...state, captureConsent: "deny" }; return notify(); },
  changePermission() { state = { ...state, copyPolicy: "deny" }; return notify(); },
  changeScope() { state = { ...state, scope: { ...scope, grantId: "other-grant" } }; return notify(); },
  protect() { state = { ...state, protection: "watermark" }; return notify(); },
  endSession() { state = { ...state, active: false }; return notify(); },
  invalidate() { invalidateCaptureCapability(capability); return inspect(); },
  replaceSurface() {
    const next = surface();
    source.replaceWith(next);
    source = next;
    state = { ...state, canvas: next };
    return notify();
  },
  removeSurface() { source.remove(); },
  inspect,
};
