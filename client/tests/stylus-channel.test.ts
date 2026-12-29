import assert from "node:assert/strict";
import { test } from "node:test";
import { createStylusChannel } from "../src/lib/stylus-channel.ts";
import { attachStylusSurface } from "../src/lib/stylus-session.ts";
import type { StylusMetadata } from "../src/lib/stylus-session.ts";

const scope = { device: {}, connection: {}, host: "windows" } as const;
const down = {
  host: "windows", gesture: 1, phase: "down",
  sample: { x: 0.5, y: 0.5, pressure: 0.25, tiltX: 0, tiltY: 0, buttons: 1, contact: true },
} as const satisfies StylusMetadata;

test("channel delivers only current-generation frames and retains only latest state", () => {
  const { controller, host } = createStylusChannel({});
  const send = controller.bind(scope);
  assert.ok(send);
  assert.equal(send(down), true);
  for (let index = 0; index < 1024; index++) {
    assert.equal(send({ ...down, phase: "move", sample: { ...down.sample, tiltY: index % 90 } }), true);
  }
  assert.equal(host.read().revision, 1025);
  assert.equal(host.read().last?.phase, "move");
  const cancel = { host: "windows", gesture: 1, phase: "cancel", reason: "module-withdrawn" } as const;
  const cancelWithSample = { ...down, ...cancel };
  assert.equal(send(cancelWithSample), true);
  assert.equal(controller.bind(null), null);
  assert.equal(send({ ...down, gesture: 2 }), false);
  assert.deepEqual(host.read().last, cancel);
  const next = controller.bind(scope);
  assert.ok(next);
  assert.equal(send(down), false);
  assert.equal(next(down), true);
  assert.equal(host.read().activeGesture, 1);
});

test("gate changes expire released samples and retain only active cancellation details", () => {
  for (const completed of [false, true]) {
    for (const [change, reason] of [
      [{ policyAllowed: false }, "policy-withdrawn"],
      [{ connection: {} }, "connection-changed"],
      [{ device: {} }, "connection-changed"],
    ] as const) {
      let now = 1;
      class Pen extends Event {
        constructor(type: string) {
          super(type);
          Object.assign(this, {
            pointerType: "pen", pointerId: 1, button: 0, clientX: 20, clientY: 40,
            pressure: 0.5, tiltX: 30, tiltY: -15, buttons: type === "pointerup" ? 2 : 3,
          });
          Object.defineProperty(this, "timeStamp", { value: now });
        }
      }
      const view = Object.assign(new EventTarget(), { PointerEvent: Pen, performance: { now: () => now } });
      const surface = Object.assign(new EventTarget(), {
        ownerDocument: Object.assign(new EventTarget(), { defaultView: view }),
        isConnected: true, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      }) as unknown as HTMLElement;
      const gate = {
        ...scope, compiled: true, runtimeEnabled: true, surfaceApproved: true,
        pointerEventsSupported: true, deviceSupported: true, policyAllowed: true,
        entitled: true, moduleNegotiated: true,
      };
      const { controller, host } = createStylusChannel({});
      const session = attachStylusSurface(surface, gate, controller);
      surface.dispatchEvent(new Pen("pointerdown"));
      if (completed) surface.dispatchEvent(new Pen("pointerup"));
      assert.equal(host.read().last?.phase, completed ? "up" : "down");
      const queued = new Pen("pointerdown");
      now++;
      session.updateGate({ ...gate, ...change });
      const expected = {
        revision: completed ? 3 : 2, activeGesture: null, cursor: null,
        last: completed ? null : { host: scope.host, gesture: 1, phase: "cancel", reason },
      };
      assert.deepEqual(host.read(), expected);
      session.updateGate(gate);
      if (!completed) surface.dispatchEvent(new Pen("pointerup"));
      surface.dispatchEvent(queued);
      assert.deepEqual(host.read(), expected);
      now++;
      surface.dispatchEvent(new Pen("pointerdown"));
      assert.equal(host.read().activeGesture, 2);
      surface.dispatchEvent(new Pen("pointerup"));
      session.dispose();
      assert.equal(host.read().last, null);
    }
  }
});
