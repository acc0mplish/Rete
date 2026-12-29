import { createElement } from "react";
import { createRoot } from "react-dom/client";
import "../../src/components/management/klic.css";
import { loadBrowserFileDrop } from "../../src/modules/browser-file-drop-entry";
import { RELAY_FILE_LIMIT } from "../../src/lib/transfer-eligibility";
import { TRANSFER_CHUNK } from "../../src/lib/transfer-stage";

const lang = new URLSearchParams(location.search).get("lang") === "ko" ? "ko" : "en";
document.documentElement.lang = lang;
let access = {
  enabled: false, platform: "web", sessionEpoch: "fixture-1", direction: "upload", route: "direct",
  directions: { upload: true, download: false }, filePolicy: "allow",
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

const { BrowserFileDrop, BrowserFileDropQueue } = await loadBrowserFileDrop();
const queue = new BrowserFileDropQueue(source);
const data = Uint8Array.from({ length: TRANSFER_CHUNK + 7 }, (_, index) => index % 251);
const extra = new TextEncoder().encode("synthetic-private-body");
const read = Blob.prototype.arrayBuffer;
let reads = 0;
let holdAt = 0;
let failAt = 0;
let release;
let last;

Blob.prototype.arrayBuffer = async function () {
  const call = ++reads;
  if (call === holdAt) await new Promise((resolve) => { release = resolve; });
  if (call === failAt) throw new Error("synthetic-private-error");
  return read.call(this);
};

function dispatch(transfer, target = document.querySelector('[data-testid="browser-drop-target"]')) {
  target.dispatchEvent(new DragEvent("dragover", { bubbles: true, cancelable: true, dataTransfer: transfer }));
  return target.dispatchEvent(new DragEvent("drop", { bubbles: true, cancelable: true, dataTransfer: transfer }));
}

function same(actual, expected) {
  return actual?.length === expected.length && actual.every((value, index) => value === expected[index]);
}

window.fileDropFixture = {
  update(patch, publish = true) {
    access = { ...access, ...patch };
    if (publish) for (const listener of listeners) listener();
  },
  drop(kind = "files", outside = false) {
    const transfer = new DataTransfer();
    if (kind === "large") {
      transfer.items.add(new File([new Uint8Array(RELAY_FILE_LIMIT + 1)], "synthetic-private-large"));
    } else if (kind !== "text") {
      transfer.items.add(new File([data], "synthetic-private-name"));
      transfer.items.add(new File([extra], "synthetic-private-extra"));
      transfer.items.add(new File([], "synthetic-private-empty"));
    }
    if (kind === "mixed" || kind === "text") transfer.items.add("synthetic-private-text", "text/plain");
    last = transfer;
    return dispatch(transfer, outside ? document.body : undefined);
  },
  replay: () => dispatch(last),
  reads: () => reads,
  hold: () => { holdAt = reads + 2; release = undefined; },
  release: () => { release?.(); release = undefined; },
  fail: () => { failAt = reads + 2; },
  exact: () => same(queue.completed(0), data) && same(queue.completed(1), extra) && queue.completed(2)?.length === 0,
  empty: () => [0, 1, 2].every((id) => queue.completed(id) === undefined),
  audit: () => queue.audit(),
};

createRoot(document.querySelector("#root")).render(createElement(BrowserFileDrop, { queue, lang }));
