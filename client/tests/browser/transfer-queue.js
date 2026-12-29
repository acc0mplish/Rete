import { createElement as h } from "react";
import { createRoot } from "react-dom/client";
import { TransferQueue } from "../../src/components/TransferQueue";
import { RELAY_FILE_LIMIT } from "../../src/lib/transfer-eligibility";
import { TransferQueueModel } from "../../src/lib/transfer-queue";
import { TRANSFER_CHUNK } from "../../src/lib/transfer-stage";

const lang = new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en";
const access = {
  filePolicy: "allow", negotiated: { independent: true, clipboard: true }, direction: "download", route: "relay",
};
const files = [
  { path: ["sample-" + "long".repeat(28)], origin: "independent", size: 1 },
  { path: ["sample-folder", "sample-a"], origin: "clipboard", size: 1 },
  { path: ["sample-folder", "sample-b"], origin: "clipboard", size: 1 },
  { path: ["sample-stalled"], origin: "independent", size: TRANSFER_CHUNK + 1 },
  { path: ["sample-relay-limit"], origin: "clipboard", size: RELAY_FILE_LIMIT + 1 },
];

const calls = [];
let fail = true;
let abortSignal;
let release;
const read = async (id, route, offset, length, signal) => {
  calls.push([id, route]);
  if (fail && (id === 1 || id === 2)) throw new Error("synthetic-private-body");
  if (id === 3 && offset > 0) {
    abortSignal = signal;
    return new Promise((resolve) => { release = () => resolve(Uint8Array.of(77)); });
  }
  return new Uint8Array(length).fill(77);
};

const root = createRoot(document.querySelector("#root"));
let model = new TransferQueueModel(files, access, read);
root.render(h(TransferQueue, { model, lang }));
window.transferFixture = {
  reset: (origin) => {
    model.destroy();
    calls.length = 0;
    fail = false;
    abortSignal = release = undefined;
    model = new TransferQueueModel(files, access, read);
    model.setAccess({ ...access, negotiated: { independent: origin === "independent", clipboard: origin === "clipboard" } });
    root.render(h(TransferQueue, { model, lang }));
  },
  negotiate: (independent) => model.setAccess({ ...access, negotiated: { independent, clipboard: true } }),
  approveUnsupported: (id) => model.approve([id], "start"),
  retry: () => { fail = false; },
  release: () => release(),
  stalled: () => !!release,
  cancelled: () => abortSignal?.aborted === true && !model.hasComplete(3),
  calls: () => calls.map(([id, route]) => [id, route]),
  complete: (id) => model.hasComplete(id),
  audit: () => model.audit(),
};
