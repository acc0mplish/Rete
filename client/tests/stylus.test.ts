import assert from "node:assert/strict";
import { test } from "node:test";
import { attachStylusSurface } from "../src/lib/stylus-session.ts";
import { stylusBlockReason, stylusSample } from "../src/lib/stylus.ts";
import type { StylusGate } from "../src/lib/stylus.ts";

const gate: StylusGate = {
  compiled: true, runtimeEnabled: true, surfaceApproved: true,
  pointerEventsSupported: true, deviceSupported: true, connection: {},
  host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
};

test("all stylus approvals are explicit and limited to mock Windows and Linux", () => {
  assert.equal(stylusBlockReason(gate), null);
  assert.equal(stylusBlockReason({ ...gate, host: "linux" }), null);
  const denials = [
    [{ compiled: false }, "compile-disabled"],
    [{ runtimeEnabled: false }, "runtime-disabled"],
    [{ surfaceApproved: false }, "surface-unapproved"],
    [{ pointerEventsSupported: false }, "device-unsupported"],
    [{ deviceSupported: false }, "device-unsupported"],
    [{ host: "unsupported" }, "host-unsupported"],
    [{ connection: null }, "session-inactive"],
    [{ policyAllowed: false }, "policy-withdrawn"],
    [{ entitled: false }, "entitlement-withdrawn"],
    [{ moduleNegotiated: false }, "module-withdrawn"],
  ] as const;
  for (const [override, reason] of denials) {
    assert.equal(stylusBlockReason({ ...gate, ...override }), reason);
  }
});

const bounds = { left: 20, top: 40, width: 100, height: 80 };
const input = { clientX: 45, clientY: 80, pressure: 0.5, tiltX: -90, tiltY: 90, buttons: 3 };

test("gate transitions exclude equal timestamps but fresh pen phases may share a tick", () => {
  let now = 0;
  class Pen extends Event {
    constructor(type: string) {
      super(type);
      Object.assign(this, input, { pointerType: "pen", pointerId: 11, button: 0,
        buttons: type === "pointerup" ? 0 : 1 });
      Object.defineProperty(this, "timeStamp", { value: now });
    }
  }
  const view = Object.assign(new EventTarget(), { PointerEvent: Pen, performance: { now: () => now } });
  const surface = Object.assign(new EventTarget(), {
    ownerDocument: Object.assign(new EventTarget(), { defaultView: view }),
    isConnected: true, getBoundingClientRect: () => bounds,
  }) as unknown as HTMLElement;
  const session = attachStylusSurface(surface, gate);
  let current = gate;
  for (const [block, next] of [
    [{ policyAllowed: false }, { policyAllowed: true }],
    [{ moduleNegotiated: false }, { moduleNegotiated: true }],
    [null, { connection: {} }],
    [null, { host: "linux" }],
  ] as const) {
    if (block) session.updateGate({ ...current, ...block });
    now++;
    const queued = new Pen("pointerdown");
    current = { ...current, ...next };
    session.updateGate(current);
    const before = session.readMetadata();
    surface.dispatchEvent(queued);
    assert.deepEqual(session.readMetadata(), before);
    now++;
    const fresh = new Pen("pointerdown");
    session.updateGate(current);
    surface.dispatchEvent(fresh);
    surface.dispatchEvent(new Pen("pointermove"));
    surface.dispatchEvent(new Pen("pointerup"));
    assert.deepEqual(session.readMetadata().slice(before.length).map((entry) => entry.phase),
      ["down", "move", "up"]);
  }
  session.dispose();
});

test("pressure curve, fixed local coordinates, signed tilt and barrel button metadata", () => {
  assert.deepEqual(stylusSample(input, bounds, false), {
    x: 0.25, y: 0.5, pressure: 0.25, tiltX: -90, tiltY: 90, buttons: 3, contact: true,
  });
  assert.deepEqual(stylusSample({ ...input, buttons: 2 }, bounds, true), {
    x: 0.25, y: 0.5, pressure: 0, tiltX: -90, tiltY: 90, buttons: 2, contact: false,
  });
  assert.deepEqual(stylusSample({ ...input, buttons: 1 }, bounds, true), {
    x: 0.25, y: 0.5, pressure: 0, tiltX: -90, tiltY: 90, buttons: 0, contact: false,
  });
  assert.deepEqual(stylusSample({ ...input, buttons: 34 }, bounds, true), {
    x: 0.25, y: 0.5, pressure: 0, tiltX: -90, tiltY: 90, buttons: 2, contact: false,
  });
  for (const pressure of [0, 0.25, 0.75, 1]) {
    assert.equal(stylusSample({ ...input, pressure }, bounds, false)?.pressure, pressure ** 2);
  }
});

test("invalid numerics, mouse-only buttons and out-of-bounds samples are rejected", () => {
  for (const override of [
    { pressure: NaN }, { pressure: -0.1 }, { pressure: 1.1 }, { tiltY: Infinity },
    { tiltX: -91 }, { buttons: 4 }, { buttons: 1.5 }, { buttons: 2 ** 32 + 1 },
    { clientX: 120 }, { clientX: 19 }, { clientY: 120 }, { clientY: Infinity },
  ]) {
    assert.equal(stylusSample({ ...input, ...override }, bounds, false), null);
  }
  assert.equal(stylusSample(input, { ...bounds, width: 0 }, false), null);
});
