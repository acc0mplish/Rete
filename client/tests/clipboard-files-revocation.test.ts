import assert from "node:assert/strict";
import test from "node:test";
import type { FileEntry } from "../src/lib/api.ts";
import type { ClipboardAccessState } from "../src/lib/clipboard-access.ts";
import { captureClipboardApproval } from "../src/lib/clipboard-reentry.ts";
import { createClipboardTransfer } from "../src/lib/clipboard-transfer.ts";
import { captureDownloadOffer, download, LocalFiles } from "../src/lib/files.ts";

const file = { "to-host": true, "to-controller": true } as const;
const state: ClipboardAccessState = {
  scope: { sessionId: "1", targetId: "test", generation: 1, approvalGeneration: 1 },
  active: true, consent: true, platform: "web", capabilities: { file }, policy: { file },
};
const item: FileEntry = { kind: "file", path: ["sample.txt"], size: 1, mtime: null };

function fixture() {
  const transfer = createClipboardTransfer({
    async prepare() { throw new Error("Unexpected preparation"); },
    audit() {},
  });
  transfer.update(state);
  return {
    approval(direction: "to-host" | "to-controller") {
      return captureClipboardApproval(transfer, { scope: state.scope, type: "file", direction });
    },
    reconnect() {
      transfer.update();
      transfer.update(state);
    },
  };
}

test("retired local files cannot be read, listed for announcement, or rebound", async () => {
  const { approval, reconnect } = fixture();
  const source = new File(["x"], "sample.txt");
  const dt = { items: [{ kind: "file", getAsFile: () => source }] } as unknown as DataTransfer;
  const files = LocalFiles.fromDataTransfer(dt, approval("to-host"));
  assert.ok(files);
  assert.deepEqual(await files.read(item.path, 0, 1), Uint8Array.of(120));
  reconnect();
  await assert.rejects(files.read(item.path, 0, 1), { name: "AbortError" });
  assert.throws(() => files.items(), { name: "AbortError" });
  assert.throws(() => files.withClipboardApproval(approval("to-host"), 1), { name: "AbortError" });
  assert.ok(files.has("sample.txt"));
});

test("late directory response cannot open downloads or start reads after reconnect", async () => {
  const { approval, reconnect } = fixture();
  const original = approval("to-controller");
  const items: FileEntry[] = [{ ...item, kind: "dir" }];
  let listed = false;
  const api = {
    async remoteList() {
      listed = true;
      reconnect();
      return [item];
    },
    async remoteRead(): Promise<Uint8Array> { throw new Error("Unexpected read"); },
    remoteClose() { assert.fail("Unexpected close"); },
  };
  assert.ok(captureDownloadOffer(api, 1, 1, items, original));
  assert.equal(await download(api, 1, 1, items,
    () => assert.fail("Unexpected progress"), original), false);
  assert.ok(listed);
});

test("wrong route, different session and absent approval stop before remote or browser work", async () => {
  const { approval } = fixture();
  const unexpected = () => assert.fail("Unexpected transfer work");
  const api = { remoteList: unexpected, remoteRead: unexpected, remoteClose: unexpected };
  assert.equal(await download(api, 1, 1, [item], unexpected, approval("to-host")), false);
  assert.equal(await download(api, 2, 1, [item], unexpected, approval("to-controller")), false);
  assert.equal(await download(api, 1, 1, [item], unexpected, null), false);
});

test("same SID regrant cannot rebind an issued download", async t => {
  const { approval, reconnect } = fixture();
  const original = approval("to-controller");
  const items = [{ ...item }];
  let reads = 0;
  const api = {
    remoteList: () => assert.fail("Unexpected list"),
    async remoteRead() { reads++; return Uint8Array.of(1); },
    remoteClose() {},
  };
  assert.ok(captureDownloadOffer(api, 1, 7, items, original));
  reconnect();
  const fresh = approval("to-controller");
  assert.equal(captureDownloadOffer(api, 1, 7, items, fresh), false);
  assert.equal(captureDownloadOffer(api, 1, 7, [...items], fresh), false);
  const previous = Object.getOwnPropertyDescriptor(globalThis, "window");
  t.after(() => {
    if (previous) Object.defineProperty(globalThis, "window", previous);
    else Reflect.deleteProperty(globalThis, "window");
  });
  Object.defineProperty(globalThis, "window", { configurable: true, value: {
    async showSaveFilePicker() {
      return { async createWritable() { return { async write() {}, async close() {} }; } };
    },
  } });
  for (const grant of [original, fresh, undefined]) {
    assert.equal(await download(api, 1, 7, items, () => {}, grant), false);
  }
  const current = [{ ...item }];
  assert.ok(captureDownloadOffer(api, 1, 7, current, fresh));
  assert.equal(await download({ ...api }, 1, 7, current, () => {}, fresh), false);
  assert.equal(await download(api, 1, 8, current, () => {}, fresh), false);
  assert.equal(reads, 0);
  assert.ok(await download(api, 1, 7, current, () => {}, fresh));
  assert.equal(reads, 1);
  const direct = [{ ...item }];
  for (const [sid, grant] of [[1, approval("to-host")], [2, fresh], [1, null]] as const) {
    assert.equal(await download(api, sid, 8, direct, () => assert.fail("Unexpected progress"), grant), false);
  }
  assert.ok(await download(api, 1, 8, direct, () => {}, fresh));
  assert.ok(await download(api, 1, 8, [...direct], () => {}, fresh));
  reconnect();
  const next = approval("to-controller");
  assert.equal(await download(api, 1, 8, direct, () => {}, next), false);
  assert.equal(await download(api, 1, 8, [...direct], () => {}, next), false);
  const replacement = { ...api };
  assert.equal(await download(replacement, 1, 8, direct, () => {}, next), false);
  assert.equal(await download(replacement, 1, 8, [...direct], () => {}, next), false);
  assert.equal(await download(replacement, 1, 9, [...direct], () => {}, next), false);
  assert.ok(await download(api, 1, 9, [...direct], () => {}, next));
  assert.equal(reads, 4);
});
