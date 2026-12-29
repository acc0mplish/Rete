import { createElement } from "react";
import { createRoot } from "react-dom/client";
import { TransferDropZone } from "../../src/components/TransferDropZone";
import klic from "../../src/components/management/klic.css?inline";
import { createSyntheticDrop } from "../../src/lib/drop-selection";
import { RELAY_FILE_LIMIT } from "../../src/lib/transfer-eligibility";
import { TRANSFER_CHUNK } from "../../src/lib/transfer-stage";

const lang = new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en";
document.documentElement.lang = lang;
const style = document.createElement("style");
style.textContent = klic;
document.head.append(style);

let access = {
  enabled: false, platform: "web", sessionEpoch: "synthetic-1", direction: "upload", route: "direct",
  directions: { upload: false, download: true }, filePolicy: "allow",
  negotiated: { independent: true, clipboard: false },
};
const listeners = new Set();
const source = {
  snapshot: () => access,
  subscribe(listener) {
    listeners.add(listener);
    return () => listeners.delete(listener);
  },
};

let hold = false;
let stalled;
let reads = 0;
async function read(_id, _route, offset, length, signal) {
  reads++;
  if (hold && offset > 0) {
    await new Promise((resolve) => { stalled = { signal, resolve }; });
    signal.throwIfAborted();
  }
  return new Uint8Array(length).fill(77);
}

function dispatch(transfer) {
  document.querySelector('[data-testid="drop-target"]').dispatchEvent(
    new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }),
  );
}

window.dropFixture = {
  update(patch, publish = true) {
    access = { ...access, ...patch };
    if (publish) for (const listener of listeners) listener();
  },
  drop: (sizes) => dispatch(createSyntheticDrop(sizes)),
  foreign() {
    const transfer = new DataTransfer();
    transfer.items.add(new File(["synthetic-private-body"], "synthetic-private-name"));
    dispatch(transfer);
  },
  hold: () => { hold = true; },
  release: () => { hold = false; stalled?.resolve(); },
  aborted: () => stalled?.signal.aborted === true,
  reads: () => reads,
  large: RELAY_FILE_LIMIT + 1,
  stalledSize: TRANSFER_CHUNK + 1,
};

createRoot(document.querySelector("#root")).render(createElement(TransferDropZone, { source, lang, read }));
