import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { TransferQueue } from "../../src/components/TransferQueue";
import { TransferQueueModel } from "../../src/lib/transfer-queue";

const lang = new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en";
let access = Object.freeze({
  enabled: true, platform: "web", sessionEpoch: "fixture-session", direction: "upload", route: "relay",
  directions: Object.freeze({ upload: true, download: true }), filePolicy: "allow",
  negotiated: Object.freeze({ independent: true, clipboard: true }),
});
const listeners = new Set();
function change(patch) {
  access = Object.freeze({ ...access, ...patch });
  model.setAccess(access);
  for (const listener of listeners) listener();
}
function cycleContext(field, value) {
  const original = access[field];
  change({ [field]: value });
  change({ [field]: original });
}
const source = {
  snapshot: () => access,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};
let legacyCalls = 0;
const model = new TransferQueueModel([
  { path: ["sample-clipboard"], origin: "clipboard", size: 1 },
], access, async () => {
  legacyCalls++;
  return Uint8Array.of(1);
});

const reads = [];
let fault;
const read = FileReader.prototype.readAsArrayBuffer;
FileReader.prototype.readAsArrayBuffer = function (blob) {
  reads.push(blob.size);
  const next = fault;
  fault = undefined;
  if (next === "fail") throw new Error("fixture read failure");
  if (next === "stall") return;
  read.call(this, blob);
  if (next === "revoke") change({ filePolicy: "deny" });
};

const root = createRoot(document.querySelector("#root"));
function render(enabled) {
  root.render(h(TransferQueue, { model, lang, folderSource: enabled ? source : undefined }));
}
render(false);
window.transferFolderFixture = {
  render, change, cycleContext,
  fault: (next) => { fault = next; },
  reads: () => [...reads],
  legacyCalls: () => legacyCalls,
};
