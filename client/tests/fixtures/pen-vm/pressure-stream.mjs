import assert from "node:assert/strict";
import { createStylusChannel } from "../../../src/lib/stylus-channel.ts";
import { attachStylusSurface } from "../../../src/lib/stylus-session.ts";

function capture(withdrawPolicy, platform = "linux") {
  let now = 0;
  class FixturePen extends Event {
    constructor(type, index) {
      super(type, { cancelable: true });
      const released = type === "pointerup";
      Object.assign(this, {
        pointerType: "pen", pointerId: 1, button: 0,
        clientX: 16, clientY: 32,
        pressure: released ? 0 : Math.sqrt((index + 1) / 64),
        tiltX: index - 32, tiltY: 32 - index,
        buttons: released ? 0 : 1,
      });
      Object.defineProperty(this, "timeStamp", { value: ++now });
    }
  }

  const view = Object.assign(new EventTarget(), {
    PointerEvent: FixturePen, performance: { now: () => now },
  });
  const surface = Object.assign(new EventTarget(), {
    ownerDocument: Object.assign(new EventTarget(), { defaultView: view }),
    isConnected: true,
    getBoundingClientRect: () => ({ left: 0, top: 0, width: 64, height: 64 }),
  });
  const gate = {
    host: platform, device: {}, connection: {}, compiled: true, runtimeEnabled: true,
    surfaceApproved: true, pointerEventsSupported: true, deviceSupported: true,
    policyAllowed: true, entitled: true, moduleNegotiated: true,
  };
  const inputs = [];
  const { controller, host } = createStylusChannel(surface, (input) => inputs.push(input));
  const session = attachStylusSurface(surface, gate, controller);
  try {
    assert.equal(session.reason(), null);
    for (let index = 0; index < 64; index++) {
      if (withdrawPolicy && index === 32) session.updateGate({ ...gate, policyAllowed: false });
      surface.dispatchEvent(new FixturePen(index ? "pointermove" : "pointerdown", index));
    }
    surface.dispatchEvent(new FixturePen("pointerup", 63));
    return { inputs, state: host.read() };
  } finally {
    session.dispose();
  }
}

export function captureFixedStroke() {
  return capture(false);
}

export function capturePolicyLoss() {
  return capture(true);
}

export function inspectWindowsStroke(withdrawPolicy = false) {
  const captureResult = capture(withdrawPolicy, "windows");
  assert.equal(captureResult.state.last?.host, "windows");
  return captureResult;
}

export function exactTrace({ inputs, state } = captureFixedStroke()) {
  assert.equal(inputs.length, 65);
  assert.equal(state.activeGesture, null);
  assert.equal(state.last?.phase, "up");
  const rows = inputs.map(({ phase, gesture, tool, sample }, index) => {
    const released = index === 64;
    const pressure = released ? 0 : index + 1;
    const tiltIndex = Math.min(index, 63);
    assert.equal(phase, released ? "up" : index ? "move" : "down");
    assert.equal(gesture, 1);
    assert.equal(tool, "pen");
    assert.ok(Math.abs(sample.pressure * 64 - pressure) < 1e-12);
    assert.deepEqual(
      [sample.x * 64, sample.y * 64, sample.tiltX, sample.tiltY, sample.buttons, sample.contact],
      [16, 32, tiltIndex - 32, 32 - tiltIndex, released ? 0 : 1, !released],
    );
    return [
      sample.x * 64, sample.y * 64, Math.round(sample.pressure * 64),
      sample.tiltX, sample.tiltY, Number(sample.contact),
    ].join(" ");
  });
  return ["rete-pen-v1", ...rows, ""].join("\n");
}

if (import.meta.main) {
  if (process.argv.length === 3 && process.argv[2] === "--synthetic") {
    process.stdout.write(exactTrace());
  } else if (process.argv.length === 3 && process.argv[2] === "--synthetic-windows") {
    process.stdout.write(exactTrace(inspectWindowsStroke()));
  } else {
    process.exitCode = 2;
  }
}
