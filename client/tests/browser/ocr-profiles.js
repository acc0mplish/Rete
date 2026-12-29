import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { createSyntheticCaptureCapability } from "../../src/lib/capture-access.ts";
import { loadOcrEntry } from "../../src/modules/ocr-entry.ts";

const approved = {
  enabled: true, organizationAllows: true, licenseAllows: true, localRecognitionAvailable: true,
};
let current = approved;
const listeners = new Set();
const profile = {
  current: () => current,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
function change(field, value) {
  current = { ...approved, [field]: value };
  for (const listener of listeners) listener();
}

const canvas = document.querySelector("canvas");
const context = canvas.getContext("2d");
context.fillRect(0, 0, 32, 24);
const readPixels = context.getImageData.bind(context);
let reads = 0;
context.getImageData = (...args) => {
  reads++;
  return readPixels(...args);
};
const scope = { sessionId: "profile", surfaceId: "synthetic", grantId: "local" };
let state = {
  scope, canvas, active: true, captureConsent: "allow", captureModule: "allow",
  copyPolicy: "allow", copyModule: "allow", protection: "clear",
};
const captureListeners = new Set();
const capability = createSyntheticCaptureCapability({
  scope, canvas, current: () => state,
  subscribe(listener) {
    captureListeners.add(listener);
    return () => captureListeners.delete(listener);
  },
});

let copies = 0;
let pending;
let mode;
let language = "en";
const audit = [];
function delay(action, job, signal, image) {
  return new Promise(resolve => { pending = { action, resolve: () => resolve(job), signal, image }; });
}
const commit = () => { copies++; };
const options = {
  profile, scope, capability, audit: event => audit.push(event),
  recognizer: {
    async recognize(image, signal) {
      if (mode === "read") return delay("read", "Stale synthetic text", signal, image);
      return language === "ko" ? "로컬 문자 인식" : "Rete OCR";
    },
  },
  clipboard: {
    async prepare(signal) {
      return mode === "copy" ? delay("copy", commit, signal) : commit;
    },
  },
};

const entry = await loadOcrEntry?.();
const root = createRoot(document.querySelector("main"));
function render(lang, includeProfile = true) {
  language = lang;
  if (entry) root.render(createElement(entry.default, { ...options, lang,
    profile: includeProfile ? profile : undefined }));
}
window.ocrProfiles = {
  included: !!entry, render, change,
  capture(key, value) {
    state = { ...state, [key]: value };
    for (const listener of captureListeners) listener();
  },
  delay(action) { mode = action; },
  withdrawAndResolve() {
    if (!pending) throw new Error("No pending OCR operation");
    change("licenseAllows", false);
    const aborted = pending.signal.aborted;
    const pixelsCleared = pending.image?.data.every(value => value === 0);
    change("licenseAllows", true);
    pending.resolve();
    pending = undefined;
    mode = undefined;
    return { aborted, pixelsCleared };
  },
  inspect: () => ({ reads, copies, audit, pendingAction: pending?.action ?? null }),
};
render("en", false);
