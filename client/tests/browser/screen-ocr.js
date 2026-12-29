import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createSyntheticCaptureCapability } from "../../src/lib/capture-access.ts";
import { loadOcrEntry } from "../../src/modules/ocr-entry.ts";

const { default: ScreenOcr } = await loadOcrEntry();
const profile = {
  current: () => ({
    enabled: true, organizationAllows: true, licenseAllows: true, localRecognitionAvailable: true,
  }),
  subscribe: () => () => {},
};
const scope = { sessionId: "fixture", surfaceId: "synthetic", grantId: "local" };
const canvas = document.querySelector("canvas");
const ctx = canvas.getContext("2d");
ctx.fillStyle = "#21445c";
ctx.fillRect(0, 0, canvas.width, canvas.height);
ctx.fillStyle = "#ffffff";
ctx.font = "15px sans-serif";
ctx.fillText("Rete", 4, 19);

let state = {
  scope, canvas, active: true, captureConsent: "allow", captureModule: "allow",
  copyPolicy: "allow", copyModule: "allow", protection: "clear",
};
const listeners = new Set();
const capability = createSyntheticCaptureCapability({
  scope, canvas, current: () => state,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
});

const syntheticText = "<b>Rete synthetic</b>";
const audit = [];
const reads = [];
let copies = 0;
let delayed;
let delayedCopy;
let waitCopy = false;
let expectedText = syntheticText;
let fail = false;
let wait = false;
let signal;
const options = {
  scope, capability, profile, audit: event => audit.push(event),
  recognizer: {
    async recognize(image, jobSignal) {
      signal = jobSignal;
      reads.push([image.width, image.height, image.data[3]]);
      if (fail) throw new Error(syntheticText);
      if (wait) return new Promise(resolve => { delayed = resolve; });
      return syntheticText;
    },
  },
  clipboard: {
    async prepare() {
      if (waitCopy) await new Promise(resolve => { delayedCopy = resolve; });
      return text => {
        if (text !== expectedText) throw new Error("Unexpected fixture text");
        copies++;
      };
    },
  },
};

const root = createRoot(document.querySelector("#root"));
function render(lang, available = true) {
  root.render(createElement(ScreenOcr, {
    ...options, lang, recognizer: available ? options.recognizer : undefined,
  }));
}

window.screenOcrFixture = {
  render,
  change(key, value, notify = true) {
    state = { ...state, [key]: value };
    if (notify) for (const listener of listeners) listener();
  },
  expectCopy(text) { expectedText = text; },
  holdCopy() { waitCopy = true; },
  finishCopy() { waitCopy = false; delayedCopy?.(); delayedCopy = undefined; },
  mode(mode) { wait = mode === "wait"; fail = mode === "fail"; },
  complete() { delayed?.(syntheticText); delayed = undefined; },
  inspect() { return { audit, reads, copies, aborted: signal?.aborted }; },
};
render("en");
