import assert from "node:assert/strict";
import { inspectTerminalFrames } from "../../scripts/terminal-frames.mjs";
import { terminalPreviewScene } from "../../scripts/terminal-preview.mjs";
import { createTerminalViewer } from "../../src/modules/entries/terminal-viewer.ts";
import { splitTerminalSample } from "../terminal-stream-fixture.mjs";

const [protocol, scenario] = process.argv.slice(2);
assert.ok(["kitty", "sixel"].includes(protocol));
assert.ok(["approved", "revoked", "stale", "abort"].includes(scenario));

const chunks = [];
let length = 0;
for await (const chunk of process.stdin) {
  length += chunk.length;
  assert.ok(length <= 2 * 1024 * 1024 + 8 * 14, "SSH fixture input too large");
  chunks.push(chunk);
}

const bytes = Buffer.concat(chunks, length);
const frame = inspectTerminalFrames(bytes, protocol);
const displayPoint = { x: 16, y: 9 };
const graphics = [];
const points = [];
let policyAllowed = true;
const viewer = createTerminalViewer({
  readState: () => ({
    access: {
      featureEnabled: true,
      policyAllowed,
      tier: "free",
      senderCapable: true,
      receiverCapable: true,
      userApproved: true,
    },
    capabilities: {
      outputIsTty: true,
      route: "direct",
      kittyConfirmed: protocol === "kitty",
      sixelConfirmed: protocol === "sixel",
    },
  }),
  writeGraphics: (value) => graphics.push(value),
  writeInput: (point) => points.push(point),
});

if (scenario === "stale" || scenario === "abort") {
  assert.deepEqual(frame, {
    ok: false,
    reason: scenario === "stale" ? "missing-current-frame" : "interrupted",
  });
  assert.deepEqual(graphics, []);
  assert.deepEqual(points, []);
} else {
  assert.deepEqual(frame, {
    ok: true, protocol, generation: 2, width: 32, height: 18, stale: 1,
  });
  const scene = terminalPreviewScene();
  const view = viewer.viewport(scene, frame);
  assert.deepEqual(viewer.attach(), { ok: true, protocol });
  assert.deepEqual(viewer.render(scene, view), { ok: true, protocol });
  const currentFrames = splitTerminalSample(bytes).filter(
    (record) => record[0] === 2 && record.readUInt32BE(2) === frame.generation,
  );
  assert.equal(currentFrames.length, 1);
  assert.deepEqual(graphics.map((value) => Buffer.from(value, "ascii")), [
    currentFrames[0].subarray(14),
  ]);

  if (scenario === "revoked") {
    policyAllowed = false;
    assert.equal(viewer.input(view, displayPoint).reason, "not-eligible");
    assert.equal(viewer.render(scene, view).reason, "not-eligible");
    viewer.revoke();
    policyAllowed = true;
    assert.equal(viewer.input(view, displayPoint).reason, "revoked");
    assert.equal(viewer.render(scene, view).reason, "revoked");
    assert.equal(graphics.length, 1);
    assert.deepEqual(points, []);
  } else {
    assert.deepEqual(viewer.input(view, displayPoint), { ok: true, point: { x: 24, y: 12 } });
    assert.deepEqual(points, [{ x: 24, y: 12 }]);
    process.stdout.write(JSON.stringify({ generation: frame.generation, point: points[0] }) + "\n");
  }
}
