import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { test } from "node:test";
import { fileURLToPath } from "node:url";
import { capturePolicyLoss } from "./fixtures/pen-vm/pressure-stream.mjs";

const script = fileURLToPath(new URL("./fixtures/pen-vm/pressure-stream.mjs", import.meta.url));

test("only the exact direct CLI invocation emits the fixed pen trace", () => {
  const run = (...args: string[]) => spawnSync(process.execPath, [script, ...args], {
    encoding: "utf8", input: "ignored input\n", timeout: 5000,
  });
  for (const args of [[], ["--other"], ["--synthetic", "extra"]]) {
    const result = run(...args);
    assert.equal(result.status, 2, result.stderr);
    assert.equal(result.stdout, "");
  }
  const rows = Array.from({ length: 64 }, (_, index) =>
    `16 32 ${index + 1} ${index - 32} ${32 - index} 1`);
  const result = run("--synthetic");
  assert.equal(result.status, 0, result.stderr);
  assert.equal(result.stdout, ["rete-pen-v1", ...rows, "16 32 0 31 -31 0", ""].join("\n"));
  const fixture = new URL("./fixtures/pen-vm/pressure-stream.mjs", import.meta.url);
  const imported = spawnSync(process.execPath, [
    "--input-type=module", "--eval", `await import(${JSON.stringify(fixture.href)})`,
    "--", "--synthetic",
  ], { encoding: "utf8", timeout: 5000 });
  assert.equal(imported.status, 0, imported.stderr);
  assert.equal(imported.stdout, "");
});

test("production policy withdrawal cancels the admitted stroke at sample 32", () => {
  const { inputs, state } = capturePolicyLoss();
  assert.equal(inputs.length, 33);
  for (let index = 0; index < 32; index++) {
    const input = inputs[index];
    assert.equal(input.phase, index === 0 ? "down" : "move");
    assert.ok(Math.abs(input.sample.pressure * 64 - (index + 1)) < 1e-12);
  }
  const cancel = { gesture: 1, phase: "cancel", reason: "policy-withdrawn" };
  assert.deepEqual(inputs[32], cancel);
  assert.deepEqual(state.last, { host: "linux", ...cancel });
  assert.equal(state.activeGesture, null);
  assert.equal(state.cursor, null);
});
