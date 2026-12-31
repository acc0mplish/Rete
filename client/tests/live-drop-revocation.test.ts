import test from "node:test";
import assert from "node:assert/strict";
import { LocalFiles } from "../src/lib/files.ts";

function isAbort(error: unknown): boolean {
  return error instanceof Error && error.name === "AbortError";
}

function mockTransfer(name = "a.txt", text = "hello") {
  const bytes = new TextEncoder().encode(text);
  let slices = 0;
  const file = {
    name,
    size: bytes.length,
    lastModified: 0,
    slice(start = 0, end = bytes.length) {
      slices++;
      return {
        async arrayBuffer() {
          return bytes.slice(start, end).buffer;
        },
      };
    },
  };
  const dt = {
    items: [{
      kind: "file",
      webkitGetAsEntry: () => null,
      getAsFile: () => file,
    }],
  } as unknown as DataTransfer;
  return { dt, slices: () => slices };
}

test("staged drop requires approval before consuming the transfer", () => {
  let itemReads = 0;
  const dt = {
    get items() {
      itemReads++;
      return [];
    },
  } as unknown as DataTransfer;
  assert.throws(() => LocalFiles.fromStagedDrop(dt, 7, () => false), isAbort);
  assert.equal(itemReads, 0);
});

test("staged drop reads abort after approval is revoked", async () => {
  let allowed = true;
  const { dt, slices } = mockTransfer();
  const files = LocalFiles.fromStagedDrop(dt, 7, () => allowed);
  assert.ok(files);
  assert.equal(files.governed, true);

  // Reads require an explicitly bound channel.
  await assert.rejects(files.read(["a.txt"], 0, 5, 7), isAbort);
  assert.equal(slices(), 0);

  const channel = {};
  files.bindChannel(7, channel, () => true);
  const bytes = await files.read(["a.txt"], 0, 5, 7);
  assert.equal(new TextDecoder().decode(bytes), "hello");
  assert.equal(slices(), 1);

  allowed = false;
  await assert.rejects(files.read(["a.txt"], 0, 5, 7), isAbort);
  await assert.rejects(files.list([], 7), isAbort);
  assert.throws(() => files.items(7), isAbort);
  assert.equal(slices(), 1);
  assert.equal(files.governed, true);
});

test("staged drop rejects missing, replaced and wrong-session access", async () => {
  let allowed = true;
  const first = mockTransfer();
  const files = LocalFiles.fromStagedDrop(first.dt, 7, () => allowed);
  assert.ok(files);

  assert.throws(() => files.bindChannel(7, undefined, () => true), isAbort);
  assert.throws(() => files.bindChannel(8, {}, () => true), isAbort);

  const channel = {};
  files.bindChannel(7, channel, () => true);
  assert.throws(() => files.bindChannel(7, {}, () => true), isAbort);

  await assert.rejects(files.read(["a.txt"], 0, 5, 8), isAbort);
  await assert.rejects(files.list([], 8), isAbort);
  assert.throws(() => files.items(8), isAbort);

  const bytes = await files.read(["a.txt"], 0, 5, 7);
  assert.equal(new TextDecoder().decode(bytes), "hello");

  allowed = false;
  await assert.rejects(files.read(["a.txt"], 0, 5, 7), isAbort);
});

test("staged drop rejects invalidated callbacks and changed epochs", async () => {
  const revoked = mockTransfer();
  assert.throws(
    () => LocalFiles.fromStagedDrop(revoked.dt, 7, () => { throw new Error("gone"); }),
    isAbort,
  );

  let allowed = true;
  const { dt } = mockTransfer();
  const files = LocalFiles.fromStagedDrop(dt, 7, () => allowed);
  assert.ok(files);
  files.bindChannel(7, {}, () => true);

  await assert.rejects(files.read(["a.txt"], 0, 5, 7, () => false), isAbort);
  // Once the epoch has changed the staged offer stays revoked.
  await assert.rejects(files.read(["a.txt"], 0, 5, 7, () => true), isAbort);
});

test("ordinary paste API remains ungoverned", async () => {
  const { dt } = mockTransfer();
  const files = LocalFiles.fromDataTransfer(dt);
  assert.ok(files);
  assert.equal(files.governed, false);
  assert.deepEqual(files.items(), [{ path: ["a.txt"], kind: "file", size: 5, mtime: 0 }]);
  const bytes = await files.read(["a.txt"], 0, 5);
  assert.equal(new TextDecoder().decode(bytes), "hello");
});
