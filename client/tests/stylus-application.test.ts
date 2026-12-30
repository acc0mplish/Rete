import assert from "node:assert/strict";
import { test } from "node:test";
import type { StylusApplicationInput } from "../src/lib/stylus-application.ts";
import { createStylusChannel } from "../src/lib/stylus-channel.ts";
import type { StylusMetadata } from "../src/lib/stylus-session.ts";

const scope = { device: {}, connection: {}, host: "linux" } as const;
const down = {
  host: "linux", gesture: 1, phase: "down",
  sample: { x: 0.25, y: 0.5, pressure: 0.25, tiltX: -20, tiltY: 30, buttons: 32, contact: true },
} as const;
const move = { ...down, phase: "move", sample: { ...down.sample, pressure: 0.75 } } as const;
const up = {
  ...down, phase: "up", sample: { ...down.sample, pressure: 0, buttons: 0, contact: false },
} as const;

test("application receives only admitted frames in order, with owned samples and release tool", () => {
  const inputs: StylusApplicationInput[] = [];
  const { controller, host } = createStylusChannel({}, (input) => inputs.push(input));
  const send = controller.bind(scope);
  assert.ok(send);
  const frame = { ...down, sample: { ...down.sample } };
  assert.equal(send(move), false);
  assert.equal(send({ ...frame, host: "windows" }), false);
  assert.equal(send({ ...frame, phase: "unknown" } as unknown as StylusMetadata), false);
  assert.equal(send(frame), true);
  frame.sample.pressure = 0;
  assert.equal(send(frame), false);
  assert.equal(send({ ...move, sample: { ...move.sample, pressure: NaN } }), false);
  assert.equal(send(move), true);
  assert.equal(send(up), true);
  assert.equal(send(move), false);
  assert.deepEqual(inputs, [
    { gesture: 1, phase: "down", tool: "eraser", sample: down.sample },
    { gesture: 1, phase: "move", tool: "eraser", sample: move.sample },
    { gesture: 1, phase: "up", tool: "eraser", sample: up.sample },
  ]);
  for (const input of inputs) {
    assert.ok(Object.isFrozen(input));
    if (input.phase !== "cancel") assert.ok(Object.isFrozen(input.sample));
  }
  assert.deepEqual(host.read().last, up);
  assert.equal(controller.bind(null), null);
  assert.equal(inputs.length, 3);
});

test("cancellation and replacement close once, and stale senders cannot deliver", () => {
  const inputs: StylusApplicationInput[] = [];
  const { controller, host } = createStylusChannel({}, (input) => {
    inputs.push(input);
    throw new Error("drawing app failure");
  });
  const first = controller.bind(scope);
  assert.ok(first);
  assert.equal(first(down), true);
  assert.equal(first({ host: scope.host, gesture: 1, phase: "cancel", reason: "policy-withdrawn" }), true);
  assert.equal(controller.bind(null), null);
  const second = controller.bind(scope);
  assert.ok(second);
  assert.equal(first(down), false);
  assert.equal(second(down), true);
  const third = controller.bind({ ...scope, device: {} });
  assert.ok(third);
  assert.equal(host.read().activeGesture, null);
  assert.equal(second(move), false);
  assert.equal(third(move), false);
  assert.equal(third(down), true);
  assert.equal(controller.bind(null), null);
  assert.equal(third(up), false);
  assert.deepEqual(inputs.map((input) => input.phase === "cancel" ? input.reason : input.phase),
    ["down", "policy-withdrawn", "down", "connection-changed", "down", "session-inactive"]);
  assert.equal(host.read().activeGesture, null);
});
