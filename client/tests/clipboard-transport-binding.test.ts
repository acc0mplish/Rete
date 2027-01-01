import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { stripTypeScriptTypes } from "node:module";
import test from "node:test";
import vm from "node:vm";
import { captureClipboardApproval } from "../src/lib/clipboard-reentry.ts";
import { createClipboardTransfer } from "../src/lib/clipboard-transfer.ts";
import { FILE_ERRORS, LocalFiles } from "../src/lib/files.ts";
import { createRemotePowerProvider } from "../src/lib/remote-power-provider.ts";
import { composeSessionServices } from "../src/lib/session-services.ts";
import { createSessionFileDropBinding } from "../src/lib/session-file-drop-provider.ts";
import { createSessionWatermarkProvider } from "../src/lib/session-watermark-provider.ts";
import { createHostCaptureServices } from "../src/lib/session-capture-approval.ts";

const source = readFileSync(new URL("../src/lib/console.ts", import.meta.url), "utf8")
  .replace(/^import[\s\S]*?from "[^"]+";\r?\n/gm, "");
const script = stripTypeScriptTypes(source).replace(/\bexport\s+/g, "").replace(/import\.meta\.env\.DEV/g, "false").replace(/import\.meta\.env\.RETE_REGION_CAPTURE_INCLUDED/g, "false").replace(/import\.meta\.env\.VITE_RETE_SCREEN_OCR/g, "false").replace(/import\.meta\.env\.VITE_RETE_LOCAL_PRINT/g, "false");
const ConsoleLink = vm.runInNewContext(script + "\nConsoleLink", {
  FILE_ERRORS, DOMException, crypto,
  createRemotePowerProvider, composeSessionServices, createSessionFileDropBinding,
  createSessionWatermarkProvider, createHostCaptureServices,
});

function fixture() {
  const file = { "to-host": true, "to-controller": true };
  const scope = { sessionId: "1", targetId: "test", generation: 1 };
  const transfer = createClipboardTransfer({
    async prepare() { throw new Error("Unexpected preparation"); }, audit() {},
  });
  transfer.update({ scope, active: true, consent: true, platform: "web", capabilities: { file }, policy: { file } });
  const grant = (direction: "to-host" | "to-controller") =>
    captureClipboardApproval(transfer, { scope, type: "file", direction });
  const dt = { items: [{ kind: "file", getAsFile: () => new File(["x"], "sample.txt") }] } as unknown as DataTransfer;
  const files = LocalFiles.fromDataTransfer(dt, grant("to-host"));
  assert.ok(files);
  const calls: string[] = [];
  const ids: string[] = [];
  const binary: ArrayBuffer[] = [];
  const replies: string[] = [];
  const link = Object.assign(Object.create(ConsoleLink.prototype), {
    connected: true, local: [], chans: new Map([[1, { sid: 1 }], [2, { sid: 2 }]]),
    async call(cmd: string, args: { offerId: string }) { calls.push(cmd); ids.push(args.offerId); },
    post(message: { data?: ArrayBuffer; text?: string }) {
      if (message.data) binary.push(message.data);
      if (message.text) replies.push(message.text);
    },
  });
  return { link, files, grant, dt, calls, ids, binary, replies, revoke: () => transfer.update() };
}

const path = ["sample.txt"];
const aborted = { name: "AbortError" };

test("governed offer validates SID and live channel before indexing or sending", async () => {
  const { link, files, grant, dt, calls, revoke } = fixture();
  assert.equal(LocalFiles.fromDataTransfer(dt, null), null);
  assert.throws(() => LocalFiles.fromDataTransfer(dt, grant("to-controller")), aborted);
  assert.throws(() => files.items(2), aborted);
  await assert.rejects(files.read(path, 0, 1, 2), aborted);
  await assert.rejects(files.list(path, 2), aborted);
  await assert.rejects(link.offerFiles(2, files), aborted);
  link.chans.delete(1);
  await assert.rejects(link.offerFiles(1, files), aborted);
  assert.equal(link.local.length, 0);
  assert.deepEqual(calls, []);
  link.chans.set(1, { sid: 1 });
  await link.offerFiles(1, files);
  revoke();
  await assert.rejects(link.offerFiles(1, files), aborted);
  assert.deepEqual(calls, ["offerFiles"]);
});

test("missing, wrong, and replaced control channels withhold bytes even during read", async () => {
  const { link, files, binary } = fixture();
  await link.offerFiles(1, files);
  for (const sid of [undefined, 2, 1]) await link.answerRead(1, path, 0, 1, sid, link.local[0].offerId);
  const pending = link.answerRead(2, path, 0, 1, 1, link.local[0].offerId);
  link.chans.set(1, { sid: 1 });
  await pending;
  assert.deepEqual(binary.map(buffer => buffer.byteLength), [9, 9, 10, 9]);
});

test("pending directory listing cannot disclose entries after revocation", async () => {
  const { link, grant, replies, revoke } = fixture();
  let finish!: (batch: unknown[]) => void;
  const directory = { isDirectory: true, name: "dir", createReader: () => ({
    readEntries(resolve: typeof finish) { finish = resolve; },
  }) };
  const dt = { items: [{ kind: "file", webkitGetAsEntry: () => directory }] } as unknown as DataTransfer;
  const files = LocalFiles.fromDataTransfer(dt, grant("to-host"));
  await link.offerFiles(1, files);
  const pending = link.answerList(1, ["dir"], 1, link.local[0].offerId);
  await Promise.resolve();
  revoke();
  finish([]);
  await pending;
  assert.ok(JSON.parse(replies[0]).error);
  assert.equal(JSON.parse(replies[0]).entries, undefined);
});

test("personal files keep legacy callbacks without SID", async () => {
  const { link, dt, binary } = fixture();
  link.chans.clear();
  await link.offerFiles(1, LocalFiles.fromDataTransfer(dt));
  await link.answerRead(1, path, 0, 1);
  assert.equal(binary[0].byteLength, 10);
});

test("a new channel with the same SID cannot reoffer approved files", async () => {
  const { link, files, calls, binary } = fixture();
  await link.offerFiles(1, files);
  link.chans.set(1, { sid: 1 });
  await assert.rejects(link.offerFiles(1, files), aborted);
  await link.answerRead(1, path, 0, 1, 1, link.local[0].offerId);
  assert.deepEqual(calls, ["offerFiles"]);
  assert.equal(binary[0].byteLength, 9);
});

test("scoped reads and listings isolate same-name personal and managed offers", async () => {
  const { link, grant, binary, replies } = fixture();
  for (const [sid, label] of [[1, "managed"], [2, "personal"]] as const) {
    const child = { isDirectory: true, name: label };
    const dir = { isDirectory: true, name: "dir", createReader() {
      const entries = [child];
      return { readEntries(done: (batch: unknown[]) => void) { done(entries.splice(0)); } };
    } };
    const dt = { items: [
      { kind: "file", getAsFile: () => new File([label], path[0]) },
      { kind: "file", webkitGetAsEntry: () => dir },
    ] } as unknown as DataTransfer;
    await link.offerFiles(sid, LocalFiles.fromDataTransfer(dt, sid === 1 ? grant("to-host") : undefined));
  }
  for (const sid of [1, 2, undefined, 3]) {
    const id = link.local.find((entry: { sid: number }) => entry.sid === sid)?.offerId;
    await link.answerRead(1, path, 0, 20, sid, id);
    await link.answerList(2, ["dir"], sid, id);
  }
  assert.deepEqual(binary.map(buf => new TextDecoder().decode(buf.slice(9))), ["managed", "personal", "", ""]);
  assert.deepEqual(replies.map(raw => JSON.parse(raw).entries?.[0].path[0]),
    ["managed", "personal", undefined, undefined]);
});

test("delayed wire requests cannot cross a regrant for the same SID and names", async () => {
  const a = fixture();
  const b = fixture();
  const { link, ids, binary, replies } = a;
  for (const [source, label] of [[a, "A"], [b, "B"]] as const) {
    const children = [{ name: label, isDirectory: true }];
    const dir = { name: "dir", isDirectory: true, createReader: () => ({
      readEntries(done: (entries: unknown[]) => void) { done(children.splice(0)); },
    }) };
    const dt = { items: [
      { kind: "file", getAsFile: () => new File([label], path[0]) },
      { kind: "file", webkitGetAsEntry: () => dir },
    ] } as unknown as DataTransfer;
    await link.offerFiles(1, LocalFiles.fromDataTransfer(dt, source.grant("to-host")));
    if (source === a) a.revoke();
  }
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1]);
  for (const offerId of [ids[0], undefined, "missing", ids[1], ids[1]]) {
    const req = binary.length + 1;
    if (req === 5) b.revoke();
    link.onText(JSON.stringify({ type: "fileRead", req, path, sid: 1, offerId, offset: 0, len: 1 }));
    link.onText(JSON.stringify({ type: "fileList", req, path: ["dir"], sid: 1, offerId }));
    await new Promise(resolve => setImmediate(resolve));
  }
  assert.deepEqual(binary.map(buf => new TextDecoder().decode(buf.slice(9))), ["", "", "", "B", ""]);
  assert.deepEqual(replies.map(raw => JSON.parse(raw).entries?.[0].path[0]),
    [undefined, undefined, undefined, "B", undefined]);
});

test("same SID and name switch from governed to personal without reusing authority", async () => {
  const { link, files, ids, binary, revoke } = fixture();
  await link.offerFiles(1, files);
  const personal = (text: string) => LocalFiles.fromDataTransfer({
    items: [{ kind: "file", getAsFile: () => new File([text], path[0]) }],
  } as unknown as DataTransfer);
  await link.offerFiles(1, personal("new"));
  assert.ok(ids[0] && ids[1] && ids[0] !== ids[1]);
  await link.answerRead(0, path, 0, 8, 1, ids[1]);
  await link.answerRead(0, path, 0, 8, 1, ids[0]);
  revoke();
  for (const id of [ids[0], undefined, ids[1]]) await link.answerRead(1, path, 0, 8, 1, id);
  await link.answerRead(2, path, 0, 8, undefined, ids[1]);
  await link.offerFiles(1, personal("next"));
  assert.ok(ids[2] && ids[2] !== ids[1]);
  for (const id of [ids[0], undefined, ids[1], ids[2]]) await link.answerRead(3, path, 0, 8, 1, id);
  assert.deepEqual(binary.map(buf => new TextDecoder().decode(buf.slice(9))),
    ["new", "x", "", "", "new", "", "", "", "new", "next"]);
});

test("rejected governed offer cannot shadow a legacy personal callback", async () => {
  const { link, files, dt, binary } = fixture();
  const call = link.call;
  link.call = async () => { throw new Error("rejected"); };
  await assert.rejects(link.offerFiles(1, files), /rejected/);
  link.call = call;
  await link.offerFiles(1, files);
  link.chans.clear();
  await link.offerFiles(1, LocalFiles.fromDataTransfer(dt));
  await link.answerRead(1, path, 0, 1);
  await link.offerFiles(1, LocalFiles.fromDataTransfer(dt));
  await link.answerRead(2, path, 0, 1);
  const other = { items: [{ kind: "file", getAsFile: () => new File(["z"], "other") }] } as unknown as DataTransfer;
  await link.offerFiles(1, LocalFiles.fromDataTransfer(other));
  await link.answerRead(3, path, 0, 1);
  assert.deepEqual(binary.map(buf => buf.byteLength), [10, 9, 9]);
});

test("revoked governed offer rejects before RPC", async () => {
  const { link, calls } = fixture();
  let revoked = true;
  const governed = {
    items: () => [],
    governed: true,
    bindChannel() {},
    checkAccess(_s: number, current: () => boolean) {
      if (revoked || !current()) throw new DOMException("expired", "AbortError");
    },
  };
  await assert.rejects(link.offerFiles(1, governed), aborted);
  assert.equal(calls.length, 0);
});

test("evicted governed offers have stale current validators", async () => {
  const { link } = fixture();
  let revoked = false;
  const validators: Array<() => boolean> = [];
  const governed = () => ({
    items: () => [],
    governed: true,
    bindChannel(_s: number, _c: unknown, current: () => boolean) { validators.push(current); },
    checkAccess(_s: number, current: () => boolean) {
      if (revoked || !current()) throw new DOMException("expired", "AbortError");
    },
  });
  link.chans.set(3, { sid: 3 });
  for (const sid of [1, 2, 3]) await link.offerFiles(sid, governed());
  assert.equal(validators.length, 3);
  assert.equal(validators[0](), false);
  assert.equal(validators[2](), true);
});

test("staged drop requires bind and live permission for items and reads", async () => {
  const { dt, link, calls, ids } = fixture();
  let allowed = true;
  const staged = LocalFiles.fromStagedDrop(dt, 1, () => allowed)!;
  assert.throws(() => staged.items(1), aborted);
  await link.offerFiles(1, staged);
  assert.deepEqual(calls, ["offerFiles"]);
  assert.equal(ids.length, 1);
  assert.equal(link.local.length, 1);
  assert.equal(link.local[0].offerId, ids[0]);
  const data = await staged.read(path, 0, 1, 1, link.local[0].current);
  assert.equal(data.byteLength, 1);
  assert.equal(new TextDecoder().decode(data as ArrayBuffer), "x");
  allowed = false;
  await assert.rejects(staged.read(path, 0, 1, 1, link.local[0].current), aborted);
});
