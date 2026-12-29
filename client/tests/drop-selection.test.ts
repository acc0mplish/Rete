import assert from "node:assert/strict";
import { test } from "node:test";
import { syntheticDropSelection, takeSyntheticDrop } from "../src/lib/drop-selection.ts";
import { RELAY_FILE_LIMIT, SYNTHETIC_FILE_COUNT, SYNTHETIC_FILE_LIMIT } from "../src/lib/transfer-eligibility.ts";

test("synthetic selection uses immutable generated names and total size for confirmation", () => {
  const sizes = [RELAY_FILE_LIMIT, 1];
  const selection = syntheticDropSelection(sizes);
  sizes[0] = 0;
  assert.equal(selection.bytes, RELAY_FILE_LIMIT + 1);
  assert.equal(selection.large, true);
  assert.equal(syntheticDropSelection([RELAY_FILE_LIMIT]).large, false);
  assert.deepEqual(selection.files[1], { origin: "independent", path: ["sample-2.bin"], size: 1 });
  assert(Object.isFrozen(selection.files[1].path));
  assert.equal(syntheticDropSelection([0]).bytes, 0);
});

test("synthetic selection bounds both the count and total byte size", () => {
  for (const sizes of [[], [-1], [1.5], [NaN], [Infinity], Array<number>(1),
    [SYNTHETIC_FILE_LIMIT, 1], Array<number>(SYNTHETIC_FILE_COUNT + 1).fill(0)]) {
    assert.throws(() => syntheticDropSelection(sizes), /invalid synthetic/);
  }
});

test("accessors and inherited sizes cannot supply synthetic files", () => {
  let reads = 0;
  const changing = Object.defineProperty([1], 0, {
    get: () => ++reads === 1 ? 1 : RELAY_FILE_LIMIT + 1,
  });
  const inherited = Array<number>(1);
  Object.setPrototypeOf(inherited, [1]);
  for (const sizes of [changing, inherited, Object.defineProperty([1], 0, { get: undefined, set() {} })]) {
    assert.throws(() => syntheticDropSelection(sizes), /invalid synthetic/);
  }
  assert.equal(reads, 0);
});

test("dense own sizes determine totals and queued files at exact limits", () => {
  const sizes = Array<number>(SYNTHETIC_FILE_COUNT).fill(0);
  sizes[0] = RELAY_FILE_LIMIT;
  sizes[1] = SYNTHETIC_FILE_LIMIT - RELAY_FILE_LIMIT;
  sizes[Symbol.iterator] = () => [1][Symbol.iterator]();
  const selection = syntheticDropSelection(Object.freeze(sizes));
  assert.equal(selection.files.length, SYNTHETIC_FILE_COUNT);
  assert.equal(selection.bytes, SYNTHETIC_FILE_LIMIT);
  assert.equal(selection.large, true);
  assert.equal(selection.files.reduce((sum, file) => sum + file.size, 0), selection.bytes);
  assert.ok(Object.isFrozen(selection.files) && selection.files.every(file => Object.isFrozen(file)));
});

test("unknown drops are rejected without inspecting their properties", () => {
  const transfer = new Proxy({}, {
    get() { throw new Error("unexpected property access"); },
  }) as DataTransfer;
  assert.equal(takeSyntheticDrop(transfer), undefined);
});
