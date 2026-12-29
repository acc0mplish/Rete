import assert from "node:assert/strict";
import { readFileSync } from "node:fs";
import { createRequire } from "node:module";
import { performance } from "node:perf_hooks";
import { pathToFileURL } from "node:url";
import { alternateExit, alternateLine, primaryLine } from "./corpus.mjs";

const require = createRequire(import.meta.url);
const { version } = require("@xterm/xterm/package.json");
assert.equal(version, "6.0.0");
const { Terminal } = require("@xterm/xterm");
const exit = Buffer.from(alternateExit);
const rounds = 7;

export function measureRound(input) {
  const split = input.length - exit.length;
  assert.ok(split > 0 && input.subarray(split).equals(exit), "Invalid VT corpus suffix");
  const beforeExit = input.subarray(0, split);
  const afterExit = input.subarray(split);
  const terminal = new Terminal({
    cols: 80,
    rows: 24,
    scrollback: 1000,
    allowProposedApi: true,
    logLevel: "off",
  });

  try {
    // The pinned bundle exposes synchronous writes on the internal core.
    const core = terminal._core;
    assert.equal(typeof core?.writeSync, "function");

    let start = performance.now();
    core.writeSync(beforeExit);
    let elapsed = performance.now() - start;
    assert.equal(terminal.buffer.active.type, "alternate");
    const alternate = terminal.buffer.active.getLine(0);
    assert.equal(alternate?.translateToString(true), alternateLine);
    const cell = alternate?.getCell(0);
    assert.ok(cell?.isFgPalette());
    assert.equal(cell.getFgColor(), 1);

    start = performance.now();
    core.writeSync(afterExit);
    elapsed += performance.now() - start;
    const primary = terminal.buffer.active;
    assert.equal(primary.type, "normal");
    assert.equal(primary.baseY, 489);
    assert.equal(primary.getLine(0)?.translateToString(true), "한글 log");
    assert.equal(primary.getLine(primary.baseY + 23)?.translateToString(true), primaryLine);

    terminal.resize(100, 24);
    assert.equal(terminal.cols, 100);
    assert.equal(terminal.rows, 24);
    assert.equal(primary.getLine(primary.baseY + 23)?.translateToString(true), primaryLine);
    return elapsed;
  } finally {
    terminal.dispose();
  }
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const input = readFileSync(0);
  measureRound(input);
  const times = Array.from({ length: rounds }, () => measureRound(input)).sort((a, b) => a - b);
  process.stdout.write(JSON.stringify({
    engine: "xterm",
    version,
    bytes: input.length,
    rounds,
    median_ms: times[Math.floor(rounds / 2)],
  }) + "\n");
}
