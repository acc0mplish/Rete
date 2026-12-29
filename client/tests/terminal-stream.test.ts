import assert from "node:assert/strict";
import { test } from "node:test";
import { inspectTerminalFrames, terminalFrameSample } from "../scripts/terminal-frames.mjs";
import { terminalPreviewScene } from "../scripts/terminal-preview.mjs";
import { createTerminalViewport, displayToSource, sourceToDisplay } from "../src/lib/terminal-viewport.ts";
import { splitTerminalSample } from "./terminal-stream-fixture.mjs";

const inspect = (records: Buffer[]) => inspectTerminalFrames(Buffer.concat(records), "kitty");
const sample = () => splitTerminalSample(terminalFrameSample("kitty"));

test("window generations keep delayed frames separate from the current image", () => {
  assert.deepEqual(inspect(sample()), {
    ok: true, protocol: "kitty", generation: 2, width: 32, height: 18, stale: 1,
  });
  const [window, frame, resized, delayed, current, end] = sample();
  assert.deepEqual(inspect([window, frame, resized, delayed, end]), {
    ok: false, reason: "missing-current-frame",
  });
  assert.deepEqual(inspect([window, frame, resized, current, delayed, end]), {
    ok: true, protocol: "kitty", generation: 2, width: 32, height: 18, stale: 1,
  });
  assert.deepEqual(inspect([window, frame, frame, end]), { ok: false, reason: "duplicate-frame" });
  assert.deepEqual(inspect([resized, current, end]), { ok: false, reason: "invalid-window" });
  assert.deepEqual(inspect([window, resized, current, end, delayed]), { ok: false, reason: "invalid-control" });
});

test("wire limits distinguish malformed sizes, frame metadata, encoding, and incomplete input", () => {
  const [window, frame, , , , end] = sample();
  for (const [width, height] of [[0, 24], [513, 1], [512, 129]]) {
    const oversized = Buffer.from(window);
    oversized.writeUInt16BE(width, 6);
    oversized.writeUInt16BE(height, 8);
    assert.deepEqual(inspect([oversized]), { ok: false, reason: "invalid-size" });
  }
  const mismatch = Buffer.from(frame);
  mismatch.writeUInt16BE(47, 6);
  assert.deepEqual(inspect([window, mismatch]), { ok: false, reason: "frame-window-mismatch" });
  mismatch.writeUInt16BE(48, 6);
  mismatch.writeUInt32BE(2, 2);
  assert.deepEqual(inspect([window, mismatch]), { ok: false, reason: "frame-window-mismatch" });
  const oversized = Buffer.from(frame);
  oversized.writeUInt32BE(1024 * 1024 + 1, 10);
  assert.deepEqual(inspect([window, oversized]), { ok: false, reason: "encoding-limit" });
  const corrupted = Buffer.from(frame);
  corrupted[14] = 0;
  assert.deepEqual(inspect([window, corrupted, end]), { ok: false, reason: "invalid-encoding" });
  assert.deepEqual(inspect([window, frame.subarray(0, 9)]), { ok: false, reason: "partial-header" });
  assert.deepEqual(inspect([window, frame.subarray(0, -1)]), { ok: false, reason: "partial-frame" });
  assert.deepEqual(inspect([window, frame]), { ok: false, reason: "interrupted" });
  assert.deepEqual(inspect([Buffer.alloc(3 * 1024 * 1024)]), { ok: false, reason: "stream-limit" });
  const windows = Array.from({ length: 9 }, (_, index) => {
    const record = Buffer.from(window);
    record.writeUInt32BE(index + 1, 2);
    return record;
  });
  assert.deepEqual(inspect(windows), { ok: false, reason: "record-limit" });
});

test("resize preserves viewport bounds and Kitty samples the expected synthetic quadrant", () => {
  const scene = terminalPreviewScene();
  const display = { width: 32, height: 18 };
  const view = createTerminalViewport(scene, display);
  assert.deepEqual(displayToSource(view, { x: 16, y: 9 }), { x: 24, y: 12 });
  assert.deepEqual(sourceToDisplay(view, { x: 24, y: 12 }), { x: 16, y: 9 });
  for (const point of [{ x: -1, y: 0 }, { x: 32, y: 0 }, { x: 0, y: 18 }, { x: NaN, y: 0 }]) {
    assert.equal(displayToSource(view, point), null);
  }
  assert.equal(sourceToDisplay(view, { x: 48, y: 0 }), null);
  const payload = sample()[4].subarray(14).toString("ascii");
  const packet = /^\x1b_Ga=T,t=d,f=24,s=32,v=18,q=2,m=0;([A-Za-z0-9+/=]+)\x1b\\$/.exec(payload);
  assert.ok(packet, "Expected one resized Kitty RGB24 packet");
  const pixels = Buffer.from(packet[1], "base64");
  assert.equal(pixels.length, 32 * 18 * 3);
  for (const [x, y, expected] of [
    [15, 8, [255, 255, 255]], [16, 8, [0, 255, 0]],
    [15, 9, [255, 0, 0]], [16, 9, [0, 0, 255]],
  ] as const) {
    const offset = (y * 32 + x) * 3;
    assert.deepEqual([...pixels.subarray(offset, offset + 3)], expected);
  }
});
