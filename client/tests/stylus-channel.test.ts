import assert from "node:assert/strict";
import { test } from "node:test";
import { createStylusChannel } from "../src/lib/stylus-channel.ts";
import { attachStylusSurface } from "../src/lib/stylus-session.ts";
import type { StylusMetadata } from "../src/lib/stylus-session.ts";

const scope = { device: {}, connection: {}, host: "windows" } as const;
const readyGate = {
  ...scope, compiled: true, runtimeEnabled: true, surfaceApproved: true,
  pointerEventsSupported: true, deviceSupported: true, policyAllowed: true,
  entitled: true, moduleNegotiated: true,
};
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
        constructor(type: string, button = 0, buttons = type === "pointerup" ? 2 : 3) {
          super(type);
          Object.assign(this, {
            pointerType: "pen", pointerId: 1, button, clientX: 20, clientY: 40,
            pressure: 0.5, tiltX: 30, tiltY: -15, buttons,
          });
          Object.defineProperty(this, "timeStamp", { value: now });
        }
      }
      const view = Object.assign(new EventTarget(), { PointerEvent: Pen, performance: { now: () => now } });
      const surface = Object.assign(new EventTarget(), {
        ownerDocument: Object.assign(new EventTarget(), { defaultView: view }),
        isConnected: true, getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
      }) as unknown as HTMLElement;
      const gate = readyGate;
      const { controller, host } = createStylusChannel({});
      const session = attachStylusSurface(surface, gate, controller);
      surface.dispatchEvent(new Pen("pointerdown"));
      if (completed) {
        surface.dispatchEvent(new Pen("pointerup"));
        surface.dispatchEvent(new Pen("pointerup", 2, 0));
      }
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
      if (!completed) {
        surface.dispatchEvent(new Pen("pointerup"));
        surface.dispatchEvent(new Pen("pointerup", 2, 0));
      }
      surface.dispatchEvent(queued);
      assert.deepEqual(host.read(), expected);
      now++;
      surface.dispatchEvent(new Pen("pointerdown"));
      assert.equal(host.read().activeGesture, 2);
      surface.dispatchEvent(new Pen("pointerup"));
      surface.dispatchEvent(new Pen("pointerup", 2, 0));
      session.dispose();
      assert.equal(host.read().last, null);
    }
  }
});

function endpointFixture() {
  let now = 1;
  type PenInit = Record<string, unknown>;
  class Pen extends Event {
    constructor(type: string, init: PenInit = {}) {
      super(type);
      Object.assign(this, {
        pointerType: "pen", pointerId: 1, button: type === "pointerdown" ? 0 : -1,
        buttons: type === "pointerup" ? 0 : 1, clientX: 20, clientY: 40,
        pressure: 0.5, tiltX: 30, tiltY: -15,
      }, init);
      Object.defineProperty(this, "timeStamp", { value: ++now });
    }
  }
  const view = Object.assign(new EventTarget(), {
    PointerEvent: Pen, performance: { now: () => now },
  });
  const document = Object.assign(new EventTarget(), { defaultView: view, hidden: false });
  const surface = Object.assign(new EventTarget(), {
    ownerDocument: document, isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 100, height: 100 }),
  }) as unknown as HTMLElement & EventTarget;
  const { controller, host } = createStylusChannel({});
  const session = attachStylusSurface(surface, readyGate, controller);
  const leaked: string[] = [];
  for (const type of ["pointerdown", "pointermove", "pointerup", "pointercancel",
    "pointerleave", "lostpointercapture"]) {
    surface.addEventListener(type, () => leaked.push(`surface:${type}`));
    document.addEventListener(type, () => leaked.push(`document:${type}`));
  }
  const dispatch = (target: "surface" | "document", event: Event) => {
    (target === "surface" ? surface : document).dispatchEvent(event);
  };
  const emit = (target: "surface" | "document", type: string, init: PenInit = {}) => {
    dispatch(target, new Pen(type, init));
  };
  const defer = (target: "surface" | "document", type: string, init: PenInit = {}) => {
    const event = new Pen(type, init);
    return () => { dispatch(target, event); };
  };
  return { session, host, emitted: leaked, emit, defer };
}

const tools = [
  { downButton: 0, contactBit: 1, liftButton: 0 },
  { downButton: 5, contactBit: 32, liftButton: 5 },
] as const;

test("chorded cancellation keeps claiming through tip lift until barrel release", () => {
  for (const tool of tools) {
    for (const cancellation of ["revocation", "dispose", "pointerleave"] as const) {
      const { session, host, emitted, emit } = endpointFixture();
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      emit("surface", "pointermove", { button: 2, buttons: tool.contactBit | 2 });
      const chorded = host.read();
      assert.equal(chorded.last?.phase, "move");
      assert.equal(chorded.activeGesture, 1);
      if (cancellation === "revocation") {
        session.updateGate({ ...readyGate, policyAllowed: false });
        session.updateGate(readyGate);
      } else if (cancellation === "dispose") {
        session.dispose();
      } else {
        emit("surface", "pointerleave", { button: -1, buttons: tool.contactBit | 2 });
      }
      const canceled = host.read();
      assert.equal(canceled.last?.phase, "cancel");
      assert.equal(canceled.activeGesture, null);
      if (cancellation === "dispose") assert.equal(canceled.last?.reason, "disposed");
      if (cancellation === "pointerleave") assert.equal(canceled.last?.reason, "pointer-left");
      if (cancellation === "revocation") {
        assert.equal(canceled.last?.reason, "policy-withdrawn");
      }
      // Intermediate tip lift leaves the barrel down: still claimed, no new frame.
      emit("surface", "pointermove", { button: tool.liftButton, buttons: 2 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      if (cancellation === "dispose") {
        // A disposed endpoint still owns the chorded pointer until final release.
        emit("document", "pointermove", { button: 0, buttons: 2 });
        emit("document", "pointerup", { button: 2, buttons: 0 });
        assert.deepEqual(host.read(), canceled);
        assert.deepEqual(emitted, []);
        session.dispose();
        continue;
      }
      // The real barrel release is also claimed and does not emit a gesture.
      emit("surface", "pointerup", { button: 2, buttons: 0 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      // A fresh stroke is admitted only after that final release.
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      assert.equal(host.read().activeGesture, 2);
      assert.equal(host.read().last?.phase, "down");
      emit("surface", "pointerup", { button: tool.liftButton, buttons: 0 });
      assert.equal(host.read().last?.phase, "up");
      assert.deepEqual(emitted, []);
      // An unrelated pen event still reaches the ordinary listener.
      emit("surface", "pointermove", { pointerId: 99, button: -1, buttons: 0 });
      assert.deepEqual(emitted, ["surface:pointermove"]);
      session.dispose();
    }
  }
});

test("valid and invalid contact ends with barrel remaining stay claimed", () => {
  for (const tool of tools) {
    for (const valid of [true, false]) {
      const { session, host, emitted, emit } = endpointFixture();
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      emit("surface", "pointermove", {
        button: tool.liftButton, buttons: 2, pressure: valid ? 0.5 : 1.5,
      });
      const ended = host.read();
      assert.equal(ended.last?.phase, valid ? "up" : "cancel");
      if (!valid) assert.equal(ended.last?.reason, "invalid-sample");
      assert.equal(ended.activeGesture, null);
      assert.deepEqual(emitted, []);
      emit("surface", "pointerup", { button: 2, buttons: 0 });
      assert.deepEqual(host.read(), ended);
      assert.deepEqual(emitted, []);
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      assert.equal(host.read().activeGesture, 2);
      assert.equal(host.read().last?.phase, "down");
      emit("surface", "pointerup", { button: tool.liftButton, buttons: 0 });
      assert.equal(host.read().last?.phase, "up");
      assert.deepEqual(emitted, []);
      session.dispose();
    }
  }
});

test("sticky contact pointerup ends the stroke and releases the pointer", () => {
  for (const tool of tools) {
    {
      const { session, host, emitted, emit } = endpointFixture();
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      emit("surface", "pointerup", { button: tool.liftButton, buttons: tool.contactBit });
      const ended = host.read();
      assert.equal(ended.last?.phase, "up");
      assert.equal(ended.activeGesture, null);
      assert.deepEqual(emitted, []);
      // The sticky contact bit is not a held barrel, so the same pointer can
      // begin a fresh stroke immediately.
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      assert.equal(host.read().activeGesture, 2);
      assert.equal(host.read().last?.phase, "down");
      emit("surface", "pointerup", { button: tool.liftButton, buttons: 0 });
      assert.equal(host.read().last?.phase, "up");
      assert.deepEqual(emitted, []);
      session.dispose();
    }
    {
      const { session, host, emitted, emit } = endpointFixture();
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      emit("surface", "pointerup", { button: tool.liftButton, buttons: tool.contactBit });
      const ended = host.read();
      assert.equal(ended.last?.phase, "up");
      assert.equal(ended.activeGesture, null);
      session.dispose();
      const disposed = host.read();
      assert.equal(disposed.last, null);
      // Disposing leaves no held claim behind: an ordinary same-pointer event
      // still reaches the regular listener.
      emit("surface", "pointermove", { pointerId: 1, button: -1, buttons: 0 });
      assert.deepEqual(host.read(), disposed);
      assert.deepEqual(emitted, ["surface:pointermove"]);
      session.dispose();
    }
  }
});

test("older queued release does not end a chorded hold claimed through a newer move", () => {
  for (const tool of tools) {
    for (const cancellation of ["revocation", "dispose"] as const) {
      const { session, host, emitted, emit, defer } = endpointFixture();
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      emit("surface", "pointermove", { button: 2, buttons: tool.contactBit | 2 });
      if (cancellation === "revocation") {
        session.updateGate({ ...readyGate, policyAllowed: false });
        session.updateGate(readyGate);
      } else {
        session.dispose();
      }
      const canceled = host.read();
      assert.equal(canceled.last?.phase, "cancel");
      assert.equal(canceled.activeGesture, null);
      const older = defer("surface", "pointermove", { button: tool.liftButton, buttons: 0 });
      emit("surface", "pointermove", { button: tool.liftButton, buttons: 2 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      // The queued release predates the newer barrel-held move and cannot
      // release the chorded claim.
      older();
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      // The final barrel release is still claimed and creates no gesture.
      emit("surface", "pointerup", { button: 2, buttons: 0 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      emit("surface", "pointermove", { pointerId: 99, button: -1, buttons: 0 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, ["surface:pointermove"]);
      session.dispose();
    }
  }
});

test("older queued release does not end a newer chorded cancellation", () => {
  for (const tool of tools) {
    for (const cancellation of ["pointerleave", "lostpointercapture", "invalid-sample"] as const) {
      const { session, host, emitted, emit, defer } = endpointFixture();
      emit("surface", "pointerdown", { button: tool.downButton, buttons: tool.contactBit });
      // Queued before the newer cancellation, but dispatched after it.
      const older = defer("surface", "pointerup", { button: tool.liftButton, buttons: 0 });
      if (cancellation === "pointerleave") {
        emit("surface", "pointerleave", { button: -1, buttons: 2 });
      } else if (cancellation === "lostpointercapture") {
        emit("surface", "lostpointercapture", { button: -1, buttons: 2 });
      } else {
        emit("surface", "pointermove", {
          button: tool.liftButton, buttons: 2, pressure: 1.5,
        });
      }
      const canceled = host.read();
      assert.equal(canceled.last?.phase, "cancel");
      assert.equal(canceled.last?.reason, {
        pointerleave: "pointer-left",
        lostpointercapture: "capture-lost",
        "invalid-sample": "invalid-sample",
      }[cancellation]);
      assert.equal(canceled.activeGesture, null);
      assert.deepEqual(emitted, []);
      // The older zero-button release predates the barrel-held claim and cannot
      // release it.
      older();
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      // The final barrel release is still claimed and emits no gesture or leak.
      emit("surface", "pointerup", { button: 2, buttons: 0 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, []);
      // Unrelated subsequent input is no longer claimed.
      emit("surface", "pointermove", { pointerId: 99, button: -1, buttons: 0 });
      assert.deepEqual(host.read(), canceled);
      assert.deepEqual(emitted, ["surface:pointermove"]);
      session.dispose();
    }
  }
});

test("held endpoint claims outside-surface events and releases on pointercancel", () => {
  {
    const { session, host, emitted, emit } = endpointFixture();
    emit("surface", "pointerdown", { button: 0, buttons: 1 });
    emit("surface", "pointermove", { button: 2, buttons: 3 });
    session.updateGate({ ...readyGate, policyAllowed: false });
    session.updateGate(readyGate);
    const canceled = host.read();
    emit("document", "pointermove", { button: 0, buttons: 2 });
    emit("document", "pointerup", { button: 2, buttons: 0 });
    assert.deepEqual(host.read(), canceled);
    assert.deepEqual(emitted, []);
    emit("surface", "pointerdown", { button: 0, buttons: 1 });
    assert.equal(host.read().activeGesture, 2);
    session.dispose();
  }
  {
    const { session, host, emitted, emit } = endpointFixture();
    emit("surface", "pointerdown", { button: 0, buttons: 1 });
    emit("surface", "pointermove", { button: 2, buttons: 3 });
    emit("document", "pointermove", { button: 0, buttons: 2 });
    const outside = host.read();
    assert.equal(outside.last?.phase, "cancel");
    assert.equal(outside.last?.reason, "pointer-left");
    assert.equal(outside.activeGesture, null);
    assert.deepEqual(emitted, []);
    emit("document", "pointerup", { button: 2, buttons: 0 });
    assert.deepEqual(host.read(), outside);
    assert.deepEqual(emitted, []);
    emit("surface", "pointerdown", { button: 0, buttons: 1 });
    assert.equal(host.read().activeGesture, 2);
    session.dispose();
  }
  {
    const { session, host, emitted, emit } = endpointFixture();
    emit("surface", "pointerdown", { button: 0, buttons: 1 });
    emit("surface", "pointermove", { button: 2, buttons: 3 });
    session.updateGate({ ...readyGate, policyAllowed: false });
    const canceled = host.read();
    session.updateGate(readyGate);
    emit("surface", "pointermove", { button: 0, buttons: 2 });
    emit("surface", "pointercancel", { button: -1, buttons: 2 });
    assert.deepEqual(host.read(), canceled);
    assert.deepEqual(emitted, []);
    emit("surface", "pointerdown", { button: 0, buttons: 1 });
    assert.equal(host.read().activeGesture, 2);
    session.dispose();
  }
});
