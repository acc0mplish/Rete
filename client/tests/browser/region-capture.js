import { createElement } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import RegionCapture from "../../src/components/RegionCapture";
import { createSyntheticCaptureCapability } from "../../src/lib/capture-access";

const root = createRoot(document.getElementById("root"));
const scope = { sessionId: "synthetic-session", surfaceId: "synthetic-frame", grantId: "explicit-grant" };
let state;
let listener;
let finish;
let borrowed;
let result;
let prepares = 0;
let commits = 0;
let draws = 0;
let aborted = false;
let delayed = false;

const drawImage = CanvasRenderingContext2D.prototype.drawImage;
const snapshots = new WeakSet();
CanvasRenderingContext2D.prototype.drawImage = function (source, ...args) {
  if (source === state.canvas) snapshots.add(this.canvas);
  else if (!snapshots.has(source)) throw new Error("Unexpected source surface");
  draws++;
  return drawImage.call(this, source, ...args);
};

const clipboard = {
  prepare(signal) {
    prepares++;
    signal.addEventListener("abort", () => { aborted = true; }, { once: true });
    const commit = (image) => {
      commits++;
      borrowed = image;
      const ctx = image.getContext("2d");
      const pixel = (x, y) => Array.from(ctx.getImageData(x, y, 1, 1).data);
      result = { size: [image.width, image.height], origin: pixel(0, 0), mark: pixel(20, 20),
        rectangle: pixel(40, 30) };
    };
    if (delayed) return new Promise((resolve) => { finish = () => resolve(commit); });
    const live = state.canvas;
    return Promise.resolve().then(() => {
      // The cropped copy must retain the original blue pixels and both marks.
      const ctx = live.getContext("2d");
      ctx.fillStyle = "#ff0000";
      ctx.fillRect(0, 0, live.width, live.height);
      return commit;
    });
  },
};

function frame() {
  const canvas = document.createElement("canvas");
  canvas.width = 320;
  canvas.height = 160;
  const ctx = canvas.getContext("2d");
  ctx.fillStyle = "#228844";
  ctx.fillRect(0, 0, 80, 160);
  ctx.fillStyle = "#244488";
  ctx.fillRect(80, 0, 240, 160);
  return canvas;
}

window.captureFixture = {
  show(mode = "allow", lang = "en") {
    flushSync(() => root.render(null));
    const canvas = frame();
    if (mode === "oversize") canvas.width = 4097;
    state = {
      scope, canvas, active: true, captureConsent: mode === "consent" ? "unknown" : "allow",
      captureModule: mode === "module" ? "deny" : "allow", copyModule: "allow",
      copyPolicy: mode === "policy" ? "unknown" : "allow",
      protection: mode === "watermark" ? "watermark" : mode === "unknown" ? "unknown" : "clear",
    };
    delayed = false;
    aborted = false;
    const capability = createSyntheticCaptureCapability({
      scope, canvas, current: () => state,
      subscribe(callback) {
        listener = callback;
        return () => { listener = undefined; };
      },
    });
    flushSync(() => root.render(createElement(RegionCapture, { scope, capability, clipboard, lang })));
  },
  delay() { delayed = true; },
  complete() { finish(); finish = undefined; },
  revoke() { state.captureConsent = "deny"; listener?.(); },
  endSession() { state.active = false; listener?.(); },
  replace() { state.canvas = frame(); listener?.(); },
  unmount() { flushSync(() => root.render(null)); },
  inspect() {
    const canvas = document.querySelector("#root canvas");
    return {
      prepares, commits, draws, aborted, result, subscribed: !!listener,
      preview: canvas ? [canvas.width, canvas.height, canvas.hidden] : null,
      borrowedSize: borrowed ? [borrowed.width, borrowed.height] : null,
    };
  },
};
