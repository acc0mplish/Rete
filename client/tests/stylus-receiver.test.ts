import assert from "node:assert/strict";
import { test } from "node:test";
import { createStylusReceiver } from "../src/lib/stylus-receiver.ts";
import type { StylusScope } from "../src/lib/stylus-receiver.ts";
import type { StylusMetadata } from "../src/lib/stylus-session.ts";

const scope: StylusScope = { target: {}, device: {}, connection: {}, host: "linux" };
const down = {
  host: "linux", gesture: 1, phase: "down",
  sample: { x: 0.25, y: 0.75, pressure: 0.25, tiltX: -20, tiltY: 45, buttons: 34, contact: true },
} as const satisfies StylusMetadata;

test("host accepts one ordered stroke with eraser, barrel, pressure and a terminal reset", () => {
  const receiver = createStylusReceiver(scope.target);
  const cancel = { host: "linux", gesture: 1, phase: "cancel", reason: "policy-withdrawn" } as const;
  assert.equal(receiver.bind(scope), true);
  assert.equal(receiver.receive(scope, { ...down, phase: "move" }), false);
  assert.equal(receiver.receive(scope, down), true);
  assert.deepEqual(receiver.read(), {
    revision: 1, activeGesture: 1, cursor: { x: 0.25, y: 0.75, tool: "eraser", barrel: true },
    last: down,
  });
  assert.equal(receiver.receive(scope, { ...down, gesture: 2 }), false);
  assert.equal(receiver.receive(scope, { ...down, host: "windows", phase: "move" }), false);
  assert.equal(receiver.receive(scope, { ...down, phase: "move", sample: { ...down.sample, pressure: NaN } }), false);
  assert.equal(receiver.receive(scope, { ...down, phase: "up" }), false);
  assert.equal(receiver.receive(scope, cancel), true);
  assert.equal(receiver.receive(scope, cancel), false);
  assert.equal(receiver.receive(scope, down), false);
  assert.deepEqual(receiver.read(), { revision: 2, activeGesture: null, cursor: null, last: cancel });
  assert.equal(receiver.receive(scope, { ...down, gesture: 2 }), true);
  const up = {
    ...down, gesture: 2, phase: "up",
    sample: { ...down.sample, buttons: 2, contact: false, pressure: 0 },
  } as const;
  assert.equal(receiver.receive(scope, up), true);
  assert.deepEqual(receiver.read(), { revision: 4, activeGesture: null, cursor: null, last: up });
});

test("unbind and replacement discard both active and completed samples", () => {
  const up = {
    ...down, phase: "up", sample: { ...down.sample, buttons: 2, pressure: 0, contact: false },
  } as const;
  for (const next of [null, { ...scope, connection: {} }]) {
    for (const completed of [false, true]) {
      const receiver = createStylusReceiver(scope.target);
      receiver.bind(scope);
      assert.equal(receiver.receive(scope, down), true);
      if (completed) assert.equal(receiver.receive(scope, up), true);
      assert.deepEqual(receiver.read().last, completed ? up : down);
      assert.equal(receiver.bind(next), true);
      assert.equal(receiver.receive(scope, up), false);
      assert.equal(receiver.receive(scope, { ...down, gesture: 2 }), false);
      assert.deepEqual(receiver.read(), {
        revision: completed ? 3 : 2, activeGesture: null, cursor: null, last: null,
      });
    }
  }
});

test("host binds exact target and generation and owns its snapshot", () => {
  const receiver = createStylusReceiver(scope.target);
  assert.equal(receiver.bind({ ...scope, target: {} }), false);
  receiver.bind(scope);
  for (const source of [{ ...scope }, { ...scope, device: {} }, { ...scope, connection: {} }]) {
    assert.equal(receiver.receive(source, down), false);
  }
  const frame = { ...down, sample: { ...down.sample } };
  assert.equal(receiver.receive(scope, frame), true);
  frame.sample.x = 0;
  const snapshot = receiver.read();
  if (snapshot.last?.phase === "down") snapshot.last.sample.x = 0.5;
  assert.deepEqual(receiver.read().last, down);
  const next = { ...scope };
  receiver.bind(next);
  assert.equal(receiver.read().activeGesture, null);
  assert.equal(receiver.receive(scope, down), false);
  assert.equal(receiver.receive(next, down), true);
});
