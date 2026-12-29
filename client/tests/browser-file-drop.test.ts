import assert from "node:assert/strict";
import test from "node:test";
import { BrowserFileDropQueue } from "../src/lib/browser-file-drop.ts";
import type { DropAccess } from "../src/lib/drop-access.ts";
import { SYNTHETIC_FILE_LIMIT } from "../src/lib/transfer-eligibility.ts";
import { TRANSFER_CHUNK } from "../src/lib/transfer-stage.ts";

const initial: DropAccess = {
  enabled: true, platform: "web", sessionEpoch: "session-1",
  route: "direct", direction: "upload", directions: { upload: true, download: false },
  filePolicy: "allow", negotiated: { independent: true, clipboard: true },
};
function queueFixture() {
  let access = initial;
  const listeners = new Set<() => void>();
  const queue = new BrowserFileDropQueue({
    snapshot: () => access,
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
  });
  const cleanup = queue.connect();
  return {
    queue, cleanup,
    update(patch: Partial<DropAccess>, publish = true) {
      access = { ...access, ...patch };
      if (publish) for (const listener of listeners) listener();
    },
  };
}

function transfer(files: File[], entry?: { isFile: boolean }, types = ["Files"]): DataTransfer {
  return {
    files: { length: files.length, item: (index: number) => files[index] },
    items: files.map(() => ({ kind: "file", webkitGetAsEntry: () => entry })),
    types,
  } as unknown as DataTransfer;
}

test("review does not read, retries require approval, and the local sink copies exact bytes", async () => {
  const { queue, cleanup } = queueFixture();
  const contents = Uint8Array.from({ length: TRANSFER_CHUNK + 3 }, (_, i) => i % 251);
  const file = new File([contents], "private-name.bin");
  const slice = file.slice.bind(file);
  let calls = 0;
  file.slice = (...args) => {
    if (++calls === 2) throw new Error(file.name);
    return slice(...args);
  };
  queue.offer(transfer([file, new File([], "private-empty.bin")]), false);
  assert.equal(calls, 0);
  assert.deepEqual(queue.audit(), []);
  assert.deepEqual(queue.snapshot().rows.map(({ state }) => state), ["ready", "ready"]);
  const progress: number[] = [];
  queue.subscribe(() => progress.push(queue.snapshot().rows[0]?.bytes ?? 0));
  await queue.approve("start");
  assert.ok(progress.includes(TRANSFER_CHUNK));
  assert.equal(queue.snapshot().rows[0].state, "failed");
  assert.equal(queue.completed(0), undefined);
  assert.deepEqual(queue.completed(1), new Uint8Array());
  await queue.approve("retry");
  assert.equal(calls, 4);
  assert.deepEqual(queue.completed(0), contents);
  queue.completed(0)?.fill(0);
  assert.deepEqual(queue.completed(0), contents);
  assert.deepEqual(queue.audit().map(({ event }) => event), ["approved", "failed", "complete", "retryApproved", "complete"]);
  assert.doesNotMatch(JSON.stringify([queue.audit(), queue.snapshot()]), /private-/);
  cleanup();
  assert.equal(queue.completed(0), undefined);
  assert.deepEqual(queue.snapshot().rows, []);
});

for (const mode of ["failed", "cancel", "revoke"]) test(`wipes both copies during stalled B: ${mode}`, { timeout: 5000 }, async () => {
  const { queue, cleanup, update } = queueFixture();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const files = [1, 2].map((tail) => {
    const file = new File([new Uint8Array(TRANSFER_CHUNK + tail).fill(7)], "fixture-" + tail);
    const slice = file.slice.bind(file);
    file.slice = (...args) => {
      const blob = slice(...args);
      if (args[0] === TRANSFER_CHUNK && (tail === 2 || mode === "failed")) blob.arrayBuffer = async () => {
        if (tail === 1) throw new Error("second chunk failed");
        entered.resolve();
        return release.promise.then(() => new ArrayBuffer(tail));
      };
      return blob;
    };
    return file;
  });
  const written = new Set<Uint8Array>();
  const set = Uint8Array.prototype.set;
  Uint8Array.prototype.set = function (source, offset) {
    set.call(this, source, offset);
    if (source.length === TRANSFER_CHUNK && files.some(file => file.size === this.length)) written.add(this);
  };
  try {
    queue.offer(transfer(files), false);
    const pending = queue.approve("start");
    await entered.promise;
    assert.deepEqual(queue.snapshot().rows.map(row => row.state), [mode === "failed" ? "failed" : "complete", "receiving"]);
    assert.equal(written.size, 4);
    for (const bytes of written) assert.equal(bytes.some(Boolean), mode !== "failed" || bytes.length === files[1].size);
    if (mode === "revoke") update({ enabled: false }); else queue.cancel();
    for (const bytes of written) assert.equal(bytes.some(Boolean), false);
    release.resolve();
    await pending;
    for (const file of files) assert.ok(new Uint8Array(await file.arrayBuffer()).every(byte => byte === 7));
  } finally {
    Reflect.deleteProperty(Uint8Array.prototype, "set");
    release.resolve();
    cleanup();
  }
});

test("rejects mixed drops and directories, including ambiguous native drops", () => {
  const { queue, cleanup } = queueFixture();
  const file = new File(["fixture"], "private-name.bin");
  for (const [event, native] of [
    [transfer([file], { isFile: false }), true],
    [transfer([file]), true],
    [transfer([file], { isFile: true }, ["Files", "text/plain"]), false],
  ] as const) {
    queue.offer(event, native);
    assert.equal(queue.snapshot().reason, "invalid");
    assert.deepEqual(queue.snapshot().rows, []);
  }
  queue.offer(transfer([file], { isFile: true }), true);
  assert.equal(queue.snapshot().rows[0].state, "ready");
  cleanup();
});

test("enforces the direct byte limit across the entire selection", () => {
  const { queue, cleanup } = queueFixture();
  const large = new File([], "private-name.bin");
  Object.defineProperty(large, "size", { value: SYNTHETIC_FILE_LIMIT });
  queue.offer(transfer([large, new File(["x"], "private-extra.bin")]), false);
  assert.equal(queue.snapshot().reason, "invalid");
  assert.deepEqual(queue.snapshot().rows, []);
  cleanup();
});

test("rejects unannounced access changes at approval and consumes denied drops", async () => {
  const { queue, cleanup, update } = queueFixture();
  const file = new File(["fixture"], "private-name.bin");
  file.slice = () => assert.fail("read without consent");
  const denied = transfer([file]);
  update({ enabled: false });
  queue.offer(denied, false);
  assert.equal(queue.snapshot().reason, "disabled");
  update({ enabled: true });
  queue.offer(denied, false);
  assert.equal(queue.snapshot().reason, "foreign");
  queue.offer(transfer([file]), false);
  update({ direction: "download" }, false);
  await queue.approve("start");
  assert.deepEqual(queue.snapshot().rows, []);
  assert.equal(queue.snapshot().reason, "direction");
  cleanup();
});

for (const revoke of ["cancel", "disconnect", "silent route change"] as const) {
  test(`discards a pending slice after ${revoke}`, { timeout: 5000 }, async () => {
    const { queue, update, cleanup } = queueFixture();
    const file = new File(["old"], "private-name.bin");
    const slice = file.slice.bind(file);
    const entered = Promise.withResolvers<void>();
    const release = Promise.withResolvers<void>();
    file.slice = (...args) => {
      const blob = slice(...args);
      const read = blob.arrayBuffer.bind(blob);
      blob.arrayBuffer = async () => {
        entered.resolve();
        await release.promise;
        return read();
      };
      return blob;
    };
    const event = transfer([file]);
    queue.offer(event, false);
    const pending = queue.approve("start");
    await entered.promise;
    if (revoke === "cancel") queue.cancel();
    if (revoke === "disconnect") {
      update({ sessionEpoch: null });
      update({ sessionEpoch: "session-2" });
    }
    if (revoke === "silent route change") update({ route: "relay" }, false);
    release.resolve();
    await pending;
    assert.equal(queue.completed(0), undefined);
    assert.deepEqual(queue.snapshot().rows, []);
    queue.offer(event, false);
    assert.equal(queue.snapshot().reason, "foreign");
    queue.offer(transfer([new File(["new"], "private-name.bin")]), false);
    await queue.approve("start");
    assert.deepEqual(queue.completed(0), new TextEncoder().encode("new"));
    cleanup();
  });
}
