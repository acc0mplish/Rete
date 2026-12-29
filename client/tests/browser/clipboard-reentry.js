import { createElement, Fragment } from "react";
import { flushSync } from "react-dom";
import { createRoot } from "react-dom/client";
import ClipboardFiles, { download, LocalFiles } from "../../src/modules/entries/clipboard-files.tsx";
import ClipboardTextImage, { createClipboardTransfer } from "../../src/modules/entries/clipboard-text-image.tsx";
import { captureClipboardApproval } from "../../src/lib/clipboard-reentry.ts";

const root = createRoot(document.getElementById("root"));
const button = document.querySelector("button");
const status = document.querySelector("[role=status]");
const scope = { sessionId: "1", targetId: "synthetic", generation: 2, approvalGeneration: 3 };
const cells = { "to-host": true, "to-controller": true };
const grants = { text: cells, image: cells, file: cells };
const state = { scope, platform: "web", active: true, consent: true, capabilities: grants, policy: grants };
const transfer = createClipboardTransfer({
  async prepare() { throw new Error("Unexpected adapter preparation"); },
  audit() {},
});
const asset = new File(["synthetic"], "sample.txt", { type: "text/plain", lastModified: 0 });
const source = new DataTransfer();
source.items.add(asset);
function freshEntry() {
  return { path: [asset.name], kind: "file", size: asset.size, mtime: asset.lastModified };
}

function requireValue(condition, label) {
  if (!condition) throw new Error(label);
}

function deferred() {
  let resolve;
  const promise = new Promise((done) => { resolve = done; });
  return { promise, resolve };
}

function approval(direction, type = "file") {
  return captureClipboardApproval(transfer, { scope, type, direction });
}

async function checkLocal(invalidate) {
  const item = freshEntry();
  const files = LocalFiles.fromDataTransfer(source, approval("to-host"));
  const started = deferred();
  const resume = deferred();
  const arrayBuffer = Blob.prototype.arrayBuffer;
  Blob.prototype.arrayBuffer = async function () {
    started.resolve();
    await resume.promise;
    return arrayBuffer.call(this);
  };
  try {
    const pending = files.read(item.path, 0, asset.size).then(() => "delivered", (error) => error.name);
    await Promise.race([started.promise, pending.then(() => { throw new Error("Read did not start"); })]);
    transfer.update(invalidate);
    transfer.update(state);
    resume.resolve();
    requireValue(await pending === "AbortError", "Late local file read escaped");
  } finally {
    Blob.prototype.arrayBuffer = arrayBuffer;
    resume.resolve();
  }
  const fresh = LocalFiles.fromDataTransfer(source, approval("to-host"));
  requireValue(new TextDecoder().decode(await fresh.read(item.path, 0, asset.size)) === "synthetic",
    "Fresh local read failed");
}

async function checkDownload(invalidate) {
  const item = freshEntry();
  let reads = 0;
  let writes = 0;
  let commits = 0;
  let aborted = 0;
  let closes = 0;
  const started = deferred();
  const resume = deferred();
  let bytes;
  // The picker returns a synthetic handle backed by memory.
  Object.defineProperty(window, "showSaveFilePicker", {
    configurable: true,
    value: async () => ({
      async createWritable() {
        return {
          async write(chunk) { writes++; bytes = new TextDecoder().decode(chunk); },
          async close() { commits++; },
          async abort() { aborted++; },
        };
      },
    }),
  });
  const api = {
    async remoteList() { throw new Error("Unexpected listing"); },
    async remoteRead() {
      reads++;
      started.resolve();
      await resume.promise;
      return new Uint8Array(await asset.arrayBuffer());
    },
    remoteClose() { closes++; },
  };
  const initialApproval = approval("to-controller");
  const pending = download(api, 1, 4, [item], () => {}, initialApproval);
  await Promise.race([started.promise, pending.then(() => { throw new Error("Download did not start"); })]);
  transfer.update(invalidate);
  transfer.update(state);
  resume.resolve();
  requireValue(await pending === false && writes === 0 && commits === 0 && aborted === 1 && closes === 1,
    "Late download reached its sink");
  requireValue(await download(api, 1, 4, [item], () => {}, initialApproval) === false && closes === 1,
    "Retired request restarted");
  const regrant = approval("to-controller");
  const nextApi = { ...api };
  requireValue(regrant && await download(api, 1, 4, [item], () => {}, regrant) === false,
    "Regrant revived a retired entry");
  requireValue(await download(nextApi, 1, 5, [item], () => {}, regrant) === false,
    "New link accepted an old entry");
  requireValue(reads === 1 && writes === 0 && commits === 0 && aborted === 1 && closes === 1,
    "Retired entry caused transfer activity");
  requireValue(await download(nextApi, 1, 5, [freshEntry()], () => {}, regrant) &&
    reads === 2 && writes === 1 && commits === 1 && closes === 2 && bytes === "synthetic",
    "Fresh download failed");
}

const labels = {
  en: { run: "Check clipboard transfer", pass: "Transfer checks passed", fail: "Transfer check failed" },
  ko: { run: "클립보드 전송 확인", pass: "전송 확인 통과", fail: "전송 확인 실패" },
};

window.showClipboardReentry = (lang) => {
  document.documentElement.lang = lang;
  button.textContent = labels[lang].run;
  status.textContent = "";
  transfer.update({ ...state, policy: { text: cells } });
  flushSync(() => root.render(createElement(Fragment, null,
    createElement(ClipboardTextImage, { transfer, lang }),
    createElement(ClipboardFiles, { transfer, lang }),
  )));
  button.onclick = async () => {
    button.disabled = true;
    try {
      requireValue(approval("to-host", "text") && !approval("to-host", "image") &&
        LocalFiles.fromDataTransfer(source, approval("to-host")) === null &&
        !approval("to-controller"), "Text-only policy allowed a binary path");
      transfer.update(state);
      for (const invalidate of [{ ...state, consent: false }, undefined]) {
        await checkLocal(invalidate);
        await checkDownload(invalidate);
      }
      status.textContent = labels[lang].pass;
    } catch (error) {
      status.textContent = labels[lang].fail;
      console.error(error);
    } finally {
      button.disabled = false;
    }
  };
};
window.showClipboardReentry("en");
