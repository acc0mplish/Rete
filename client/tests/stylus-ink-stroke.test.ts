import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { exactTrace, inspectWindowsStroke } from "./fixtures/pen-vm/pressure-stream.mjs";

const script = fileURLToPath(new URL("./fixtures/pen-vm/pressure-stream.mjs", import.meta.url));
const canonicalTrace = Buffer.from([
  "rete-pen-v1",
  ...Array.from({ length: 64 }, (_, index) =>
    `16 32 ${index + 1} ${index - 32} ${32 - index} 1`),
  "16 32 0 31 -31 0",
  "",
].join("\n"), "ascii");

test("Windows channel inspection and CLI produce the same canonical bytes", () => {
  const capture = inspectWindowsStroke();
  assert.equal(capture.state.last?.host, "windows");
  assert.deepEqual(Buffer.from(exactTrace(capture), "utf8"), canonicalTrace);

  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    timeout: 5000,
  });
  const result = run("--synthetic-windows");
  assert.equal(result.status, 0, result.stderr?.toString());
  assert.deepEqual(result.stdout, canonicalTrace);
  for (const args of [["--synthetic-windows", "extra"], ["--synthetic-windows=1"]]) {
    const rejected = run(...args);
    assert.equal(rejected.status, 2, rejected.stderr?.toString());
    assert.deepEqual(rejected.stdout, Buffer.alloc(0));
  }
});

test("Windows policy revocation ends contact and prevents a complete trace", () => {
  const capture = inspectWindowsStroke(true);
  const { inputs, state } = capture;
  assert.equal(inputs.length, 33);
  for (const [index, input] of inputs.slice(0, 32).entries()) {
    assert.equal(input.phase, index === 0 ? "down" : "move");
    assert.equal(input.sample.contact, true);
    assert.ok(Math.abs(input.sample.pressure * 64 - (index + 1)) < 1e-12);
  }
  const cancel = { gesture: 1, phase: "cancel", reason: "policy-withdrawn" };
  assert.deepEqual(inputs.slice(32), [cancel]);
  assert.deepEqual(state.last, { host: "windows", ...cancel });
  assert.equal(state.activeGesture, null);
  assert.equal(state.cursor, null);
  assert.throws(() => exactTrace(capture), { code: "ERR_ASSERTION" });
});
