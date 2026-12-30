import assert from "node:assert/strict";
import { test } from "node:test";
import { attachLocalStylus } from "../src/modules/entries/stylus.ts";
import { inkWidth } from "../src/lib/stylus-ink.ts";
import type { StylusApplicationInput } from "../src/lib/stylus-application.ts";
import type { StylusGate } from "../src/lib/stylus.ts";

type LocalGate = StylusGate & { device: object | null };
const base: LocalGate = {
  compiled: true, runtimeEnabled: true, surfaceApproved: true,
  pointerEventsSupported: true, deviceSupported: true, connection: {}, device: {},
  host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
};

type PathOp = ["moveTo" | "lineTo" | "arc", ...number[]];
type DrawOp = { op: "stroke" | "fill"; composite: string; width: number; path: PathOp[] };

function fakeCanvas(width = 160, height = 120) {
  const ops: DrawOp[] = [];
  let path: PathOp[] = [];
  const context = {
    lineCap: "", lineJoin: "", lineWidth: 0, strokeStyle: "", fillStyle: "",
    globalCompositeOperation: "source-over",
    beginPath() { path = []; },
    moveTo(x: number, y: number) { path.push(["moveTo", x, y]); },
    lineTo(x: number, y: number) { path.push(["lineTo", x, y]); },
    arc(x: number, y: number, r: number, a: number, b: number) { path.push(["arc", x, y, r, a, b]); },
    stroke() { ops.push({ op: "stroke", composite: context.globalCompositeOperation,
      width: context.lineWidth, path: [...path] }); },
    fill() { ops.push({ op: "fill", composite: context.globalCompositeOperation,
      width: context.lineWidth, path: [...path] }); },
  };
  return { canvas: { width, height, getContext: (kind: string) =>
    kind === "2d" ? context : null } as unknown as HTMLCanvasElement, ops };
}

const bounds = { left: 20, top: 40, width: 100, height: 80 };
type PointerEventType = "pointerdown" | "pointermove" | "pointerup" | "pointercancel"
  | "pointerleave" | "lostpointercapture";

function testSurface() {
  let now = 0;
  class Pen extends Event {
    constructor(type: PointerEventType, overrides: Record<string, unknown> = {}) {
      super(type);
      Object.assign(this, {
        pointerType: "pen", pointerId: 11, button: type === "pointerdown" ? 0 : -1,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: 45, clientY: 80, pressure: 0.5, tiltX: -30, tiltY: 45,
      }, overrides);
      Object.defineProperty(this, "timeStamp", { value: ++now });
    }
  }
  const view = Object.assign(new EventTarget(), { PointerEvent: Pen, performance: { now: () => now } });
  const document = Object.assign(new EventTarget(), { defaultView: view, hidden: false });
  const surface = Object.assign(new EventTarget(), { ownerDocument: document, isConnected: true,
    getBoundingClientRect: () => bounds }) as unknown as HTMLElement & EventTarget;
  const create = (type: PointerEventType, overrides: Record<string, unknown> = {}) =>
    new Pen(type, overrides);
  const send = (type: PointerEventType, overrides: Record<string, unknown> = {}) =>
    surface.dispatchEvent(create(type, overrides));
  return { surface, create, send };
}

function at(x: number, y = 0.5) {
  return { clientX: bounds.left + x * bounds.width, clientY: bounds.top + y * bounds.height };
}

test("continuous pressure sweep reaches receiver and ink on each supported platform", () => {
  const pressures = [0.1, 0.2, 0.3, 0.4, 0.5, 0.6, 0.7, 0.8, 0.9, 1];
  for (const host of ["windows", "linux"] as const) {
    const { canvas, ops } = fakeCanvas();
    const { create, send, surface } = testSurface();
    const session = attachLocalStylus(surface, { ...base, host }, canvas);
    const ink = session.ink;
    assert.ok(ink);
    const xs = pressures.map((_, index) => 0.15 + index * 0.075);
    const tiltX = (index: number) => -40 + index * 6;
    const tiltY = (index: number) => 55 - index * 5;
    send("pointerdown", { ...at(xs[0]), pressure: pressures[0], tiltX: tiltX(0), tiltY: tiltY(0) });
    let state = session.host.read();
    assert.equal(state.last?.phase, "down");
    if (state.last?.phase !== "down") throw new Error("Expected down");
    let previous = state.last.sample.pressure;
    let previousX = state.last.sample.x;
    assert.equal(previous, pressures[0] ** 2);
    assert.deepEqual(state.cursor, { x: previousX, y: 0.5, tool: "pen", barrel: false });
    assert.equal(ops.length, 1);
    assert.deepEqual([ops[0].op, ops[0].composite, ops[0].width],
      ["fill", "source-over", inkWidth(previous)]);
    for (let index = 1; index < pressures.length; index++) {
      const event = create("pointermove", { ...at(xs[index]), pressure: pressures[index],
        tiltX: tiltX(index), tiltY: tiltY(index) });
      const revision = session.host.read().revision;
      surface.dispatchEvent(event);
      surface.dispatchEvent(event);
      state = session.host.read();
      assert.equal(state.revision, revision + 1);
      assert.equal(state.last?.phase, "move");
      if (state.last?.phase !== "move") throw new Error("Expected move");
      const sample = state.last.sample;
      assert.equal(sample.pressure, pressures[index] ** 2);
      assert.ok(sample.pressure > previous);
      previous = sample.pressure;
      assert.deepEqual([sample.tiltX, sample.tiltY, sample.buttons, sample.contact],
        [tiltX(index), tiltY(index), 1, true]);
      assert.deepEqual(state.cursor, { x: sample.x, y: 0.5, tool: "pen", barrel: false });
      const op = ops.at(-1);
      assert.ok(op);
      assert.equal(ops.length, index + 1);
      assert.deepEqual([op.op, op.composite, op.width], ["stroke", "source-over", inkWidth(previous)]);
      assert.deepEqual(op.path, [["moveTo", previousX * canvas.width, 0.5 * canvas.height],
        ["lineTo", sample.x * canvas.width, 0.5 * canvas.height]]);
      previousX = sample.x;
    }
    const painted = ops.length;
    send("pointerup", { ...at(xs[xs.length - 1]), buttons: 0, pressure: 0 });
    state = session.host.read();
    assert.equal(state.last?.phase, "up");
    assert.equal(state.cursor, null);
    assert.equal(state.activeGesture, null);
    assert.equal(ops.length, painted);
    send("pointerdown", { button: 5, buttons: 32, ...at(0.5), pressure: 0.8, tiltX: 90, tiltY: -90 });
    state = session.host.read();
    assert.equal(state.last?.phase, "down");
    if (state.last?.phase !== "down") throw new Error("Expected eraser down");
    assert.deepEqual(state.cursor, { x: state.last.sample.x, y: 0.5, tool: "eraser", barrel: false });
    assert.deepEqual([state.last.sample.pressure, state.last.sample.tiltX, state.last.sample.tiltY],
      [0.8 ** 2, 90, -90]);
    assert.deepEqual([ops.at(-1)?.composite, ops.at(-1)?.width],
      ["destination-out", inkWidth(0.8 ** 2, "eraser")]);
    send("pointermove", { buttons: 34, ...at(0.75), pressure: 0.5, tiltX: 10, tiltY: -20 });
    state = session.host.read();
    assert.equal(state.last?.phase, "move");
    if (state.last?.phase !== "move") throw new Error("Expected eraser move");
    assert.deepEqual(state.cursor, { x: state.last.sample.x, y: 0.5, tool: "eraser", barrel: true });
    assert.deepEqual([state.last.sample.tiltX, state.last.sample.tiltY], [10, -20]);
    assert.deepEqual([ops.at(-1)?.composite, ops.at(-1)?.width],
      ["destination-out", inkWidth(0.25, "eraser")]);
    send("pointerup", { ...at(0.75), buttons: 0, pressure: 0 });
    assert.equal(ops.length, painted + 2);
    assert.equal(ink.read().revision, session.host.read().revision);
    session.dispose();
  }
});

test("loss of every gate cancels delivery and ink without replaying stale events", () => {
  const denials: [Partial<LocalGate>, string][] = [
    [{ compiled: false }, "compile-disabled"], [{ runtimeEnabled: false }, "runtime-disabled"],
    [{ surfaceApproved: false }, "surface-unapproved"],
    [{ pointerEventsSupported: false }, "device-unsupported"],
    [{ deviceSupported: false }, "device-unsupported"], [{ device: null }, "device-unsupported"],
    [{ host: "unsupported" }, "host-unsupported"], [{ connection: null }, "session-inactive"],
    [{ policyAllowed: false }, "policy-withdrawn"],
    [{ entitled: false }, "entitlement-withdrawn"],
    [{ moduleNegotiated: false }, "module-withdrawn"],
  ];
  for (const [change, reason] of denials) {
    const { canvas, ops } = fakeCanvas();
    const { create, send, surface } = testSurface();
    let gate: LocalGate = { ...base };
    const session = attachLocalStylus(surface, gate, canvas);
    const ink = session.ink;
    assert.ok(ink);
    const update = (next: Partial<LocalGate>) => {
      gate = { ...gate, ...next };
      session.updateGate(gate);
      return session.reason();
    };
    send("pointerdown", { ...at(0.25), pressure: 0.4 });
    send("pointermove", { ...at(0.4), pressure: 0.5 });
    const before = ops.length;
    assert.equal(before, 2);
    assert.equal(update(change), reason);
    const canceled = session.host.read();
    assert.equal(canceled.last?.phase, "cancel");
    assert.equal(canceled.last?.phase === "cancel" ? canceled.last.reason : null, reason);
    assert.equal(canceled.activeGesture, null);
    assert.equal(canceled.cursor, null);
    assert.deepEqual([ink.read().activeGesture, ink.read().lastReason], [null, reason]);
    const queued = create("pointerdown", { ...at(0.6), pointerId: 22, pressure: 0.6 });
    send("pointermove", { ...at(0.5), pointerId: 11, pressure: 0.6 });
    send("pointerup", { ...at(0.5), pointerId: 11, buttons: 0, pressure: 0 });
    assert.equal(update(base), null);
    surface.dispatchEvent(queued);
    assert.deepEqual(session.host.read(), canceled);
    assert.equal(ops.length, before);
    send("pointerdown", { ...at(0.6), pointerId: 22, pressure: 0.7 });
    const fresh = session.host.read();
    assert.equal(fresh.last?.phase, "down");
    assert.equal(fresh.last?.phase === "down" ? fresh.last.gesture : 0, 2);
    assert.equal(ink.read().activeGesture, 2);
    assert.equal(ink.read().lastReason, null);
    assert.equal(ops.length, before + 1);
    send("pointermove", { ...at(0.7), pointerId: 22, pressure: 0.8 });
    send("pointerup", { ...at(0.7), pointerId: 22, buttons: 0, pressure: 0 });
    assert.equal(ops.length, before + 2);
    assert.equal(ink.read().revision, session.host.read().revision);
    session.dispose();
  }
});

const sampleX = (x: number) => (bounds.left + x * bounds.width - bounds.left) / bounds.width;
const sampleY = (y: number) => (bounds.top + y * bounds.height - bounds.top) / bounds.height;

test("chorded barrel release keeps the stroke and sticky contact bits still release", () => {
  const cases = [
    { host: "windows", tool: "pen", contactBit: 1, downButton: 0, downButtons: 1, barrelButtons: 3 },
    { host: "linux", tool: "eraser", contactBit: 32, downButton: 5, downButtons: 32,
      barrelButtons: 34 },
  ] as const;
  for (const variant of cases) {
    const { canvas, ops } = fakeCanvas();
    const { send, surface } = testSurface();
    const inputs: StylusApplicationInput[] = [];
    const session = attachLocalStylus(
      surface, { ...base, host: variant.host }, canvas, (input) => inputs.push(input),
    );
    const ink = session.ink;
    assert.ok(ink);

    send("pointerdown", { ...at(0.2, 0.4), button: variant.downButton,
      buttons: variant.downButtons, pressure: 0.25, tiltX: -10, tiltY: 20 });
    // Pressing the barrel while in contact is a pointermove with button 2.
    send("pointermove", { ...at(0.3, 0.45), button: 2, buttons: variant.barrelButtons,
      pressure: 0.5, tiltX: -5, tiltY: 10 });
    assert.equal(ops.length, 2);
    assert.equal(inputs.length, 2);
    const chordPressSample = {
      x: sampleX(0.3), y: sampleY(0.45), pressure: 0.5 ** 2,
      tiltX: -5, tiltY: 10, buttons: variant.barrelButtons, contact: true,
    };
    assert.deepEqual(inputs[1], { gesture: 1, phase: "move", tool: variant.tool,
      sample: chordPressSample });
    let state = session.host.read();
    assert.equal(state.last?.phase, "move");
    if (!state.last || state.last.phase !== "move") throw new Error("Expected chord press move");
    assert.deepEqual(state.last.sample, chordPressSample);
    assert.deepEqual(state.cursor, { x: chordPressSample.x, y: chordPressSample.y,
      tool: variant.tool, barrel: true });

    // Releasing the barrel keeps contact: a normal pointermove with button 2
    // and only the contact bit still set.
    send("pointermove", { ...at(0.35, 0.47), button: 2, buttons: variant.contactBit,
      pressure: 0.6, tiltX: 0, tiltY: 5 });
    const releaseSample = {
      x: sampleX(0.35), y: sampleY(0.47), pressure: 0.6 ** 2,
      tiltX: 0, tiltY: 5, buttons: variant.contactBit, contact: true,
    };
    state = session.host.read();
    assert.equal(state.last?.phase, "move");
    if (!state.last || state.last.phase !== "move") throw new Error("Expected active move");
    assert.equal(state.activeGesture, 1);
    assert.deepEqual(state.last.sample, releaseSample);
    assert.deepEqual(state.cursor, { x: releaseSample.x, y: releaseSample.y,
      tool: variant.tool, barrel: false });
    assert.equal(inputs.length, 3);
    assert.deepEqual(inputs[2], { gesture: 1, phase: "move", tool: variant.tool,
      sample: releaseSample });
    assert.equal(ops.length, 3);
    const chordedMove = ops[2];
    assert.ok(chordedMove);
    assert.equal(chordedMove.width, inkWidth(releaseSample.pressure, variant.tool));

    send("pointermove", { ...at(0.4, 0.5), buttons: variant.contactBit,
      pressure: 0.75, tiltX: 12, tiltY: -15 });
    const moveSample = {
      x: sampleX(0.4), y: sampleY(0.5), pressure: 0.75 ** 2,
      tiltX: 12, tiltY: -15, buttons: variant.contactBit, contact: true,
    };
    assert.equal(inputs.length, 4);
    assert.deepEqual(inputs[3], { gesture: 1, phase: "move", tool: variant.tool, sample: moveSample });
    assert.equal(ops.length, 4);
    const moveOp = ops[3];
    assert.ok(moveOp);
    assert.equal(moveOp.width, inkWidth(moveSample.pressure, variant.tool));

    // Standard lift: pointerup reports the contact button with no contact bit.
    send("pointerup", { ...at(0.4, 0.5), button: variant.downButton, buttons: 0,
      pressure: 0.3, tiltX: 15, tiltY: -25 });
    const upSample = {
      x: sampleX(0.4), y: sampleY(0.5), pressure: 0, tiltX: 15, tiltY: -25,
      buttons: 0, contact: false,
    };
    state = session.host.read();
    assert.equal(state.last?.phase, "up");
    if (!state.last || state.last.phase !== "up") throw new Error("Expected up");
    assert.deepEqual(state.last.sample, upSample);
    assert.equal(state.activeGesture, null);
    assert.equal(state.cursor, null);
    assert.equal(inputs.length, 5);
    assert.deepEqual(inputs[4], { gesture: 1, phase: "up", tool: variant.tool, sample: upSample });
    assert.equal(ops.length, 4);

    // A lift reported as pointermove with only the barrel bit and the contact
    // button (tip 0, eraser 5) must still finish the stroke with no contact.
    send("pointerdown", { ...at(0.6, 0.6), pointerId: 22, button: variant.downButton,
      buttons: variant.downButtons, pressure: 0.6, tiltX: 0, tiltY: 0 });
    state = session.host.read();
    assert.equal(state.last?.phase, "down");
    assert.equal(state.activeGesture, 2);
    assert.equal(ops.length, 5);
    assert.equal(inputs.length, 6);
    assert.deepEqual(inputs[5], { gesture: 2, phase: "down", tool: variant.tool, sample: {
      x: sampleX(0.6), y: sampleY(0.6), pressure: 0.6 ** 2,
      tiltX: 0, tiltY: 0, buttons: variant.downButtons, contact: true,
    } });
    send("pointermove", { ...at(0.65, 0.6), pointerId: 22, button: variant.downButton,
      buttons: 2, pressure: 0.7, tiltX: 0, tiltY: 0 });
    const liftSample = {
      x: sampleX(0.65), y: sampleY(0.6), pressure: 0, tiltX: 0, tiltY: 0,
      buttons: 2, contact: false,
    };
    state = session.host.read();
    assert.equal(state.last?.phase, "up");
    if (!state.last || state.last.phase !== "up") throw new Error("Expected pointermove lift");
    assert.deepEqual(state.last.sample, liftSample);
    assert.equal(state.activeGesture, null);
    assert.equal(state.cursor, null);
    assert.equal(inputs.length, 7);
    assert.deepEqual(inputs[6], { gesture: 2, phase: "up", tool: variant.tool,
      sample: liftSample });
    assert.equal(ops.length, 5);
    assert.equal(ink.read().revision, state.revision);
    session.dispose();
  }
});

function generatedCurve(count = 80) {
  return Array.from({ length: count }, (_, index) => {
    const u = index / (count - 1);
    return {
      x: 0.1 + 0.8 * u,
      y: 0.5 + 0.28 * Math.sin(u * Math.PI * 3),
      pressure: 0.48 + 0.34 * Math.sin(u * Math.PI * 4) + 0.08 * Math.sin(u * Math.PI * 11),
      tiltX: -62 + 124 * (0.5 + 0.5 * Math.sin(u * Math.PI * 5)),
      tiltY: 70 * Math.cos(u * Math.PI * 4),
    };
  });
}

test("generated non-monotonic pressure and tilt reach the application listener and ink canvas", () => {
  const curve = generatedCurve();
  const pressures = curve.map((point) => point.pressure);
  let rises = 0;
  let falls = 0;
  for (let index = 1; index < pressures.length; index++) {
    if (pressures[index] > pressures[index - 1]) rises++;
    else if (pressures[index] < pressures[index - 1]) falls++;
  }
  assert.ok(rises >= 10 && falls >= 10, JSON.stringify({ rises, falls }));
  assert.ok(Math.min(...pressures) < 0.2 && Math.max(...pressures) > 0.8);
  const nonQuantized = curve
    .map((point) => point.pressure ** 2)
    .filter((value) => Math.abs(value * 64 - Math.round(value * 64)) > 1e-6);
  assert.ok(nonQuantized.length > 60, `Expected continuous pressure, got ${nonQuantized.length}`);

  for (const host of ["windows", "linux"] as const) {
    const { canvas, ops } = fakeCanvas();
    const { send, surface } = testSurface();
    const inputs: StylusApplicationInput[] = [];
    const session = attachLocalStylus(
      surface, { ...base, host }, canvas, (input) => inputs.push(input),
    );
    const ink = session.ink;
    assert.ok(ink);

    let previous: { x: number; y: number } | null = null;
    for (const [index, point] of curve.entries()) {
      const phase = index === 0 ? "down" : "move";
      send(index === 0 ? "pointerdown" : "pointermove", { ...at(point.x, point.y),
        pressure: point.pressure, tiltX: point.tiltX, tiltY: point.tiltY, buttons: 1 });
      const sample = {
        x: sampleX(point.x), y: sampleY(point.y), pressure: point.pressure ** 2,
        tiltX: point.tiltX, tiltY: point.tiltY, buttons: 1, contact: true,
      };
      assert.equal(inputs.length, index + 1);
      assert.deepEqual(inputs[index], { gesture: 1, phase, tool: "pen", sample });
      assert.equal(ops.length, index + 1);
      const op = ops[index];
      assert.ok(op);
      assert.equal(op.op, index === 0 ? "fill" : "stroke");
      assert.equal(op.composite, "source-over");
      assert.equal(op.width, inkWidth(sample.pressure));
      if (index === 0) {
        assert.deepEqual(op.path, [["arc", sample.x * canvas.width, sample.y * canvas.height,
          inkWidth(sample.pressure) / 2, 0, Math.PI * 2]]);
      } else {
        assert.ok(previous);
        assert.deepEqual(op.path, [
          ["moveTo", previous.x * canvas.width, previous.y * canvas.height],
          ["lineTo", sample.x * canvas.width, sample.y * canvas.height],
        ]);
      }
      previous = { x: sample.x, y: sample.y };
    }
    assert.equal(ops.length, curve.length);
    assert.ok(new Set(ops.map((op) => op.width)).size > 64);
    assert.ok(ops.some((op, index) => index > 0 && op.width > ops[index - 1].width));
    assert.ok(ops.some((op, index) => index > 0 && op.width < ops[index - 1].width));

    const last = curve[curve.length - 1];
    assert.ok(last);
    send("pointerup", { ...at(last.x, last.y), button: 0, buttons: 0,
      pressure: last.pressure, tiltX: last.tiltX, tiltY: last.tiltY });
    const upSample = {
      x: sampleX(last.x), y: sampleY(last.y), pressure: 0,
      tiltX: last.tiltX, tiltY: last.tiltY, buttons: 0, contact: false,
    };
    assert.equal(inputs.length, curve.length + 1);
    assert.deepEqual(inputs[curve.length],
      { gesture: 1, phase: "up", tool: "pen", sample: upSample });
    let state = session.host.read();
    assert.equal(state.last?.phase, "up");
    if (!state.last || state.last.phase !== "up") throw new Error("Expected up");
    assert.deepEqual(state.last.sample, upSample);
    assert.equal(state.activeGesture, null);
    assert.equal(state.cursor, null);
    assert.equal(ops.length, curve.length);
    assert.equal(ink.read().revision, state.revision);

    const cancelContacts = 16;
    const paintedBeforeCancel = ops.length;
    for (let index = 0; index < cancelContacts; index++) {
      const point = curve[index];
      assert.ok(point);
      const phase = index === 0 ? "down" : "move";
      send(index === 0 ? "pointerdown" : "pointermove", { ...at(point.x, point.y),
        pointerId: 22, pressure: point.pressure, tiltX: point.tiltX, tiltY: point.tiltY,
        buttons: 1 });
      const sample = {
        x: sampleX(point.x), y: sampleY(point.y), pressure: point.pressure ** 2,
        tiltX: point.tiltX, tiltY: point.tiltY, buttons: 1, contact: true,
      };
      assert.deepEqual(inputs.at(-1), { gesture: 2, phase, tool: "pen", sample });
    }
    assert.equal(ops.length, paintedBeforeCancel + cancelContacts);
    session.updateGate({ ...base, host, policyAllowed: false });
    state = session.host.read();
    assert.equal(state.last?.phase, "cancel");
    if (!state.last || state.last.phase !== "cancel") throw new Error("Expected cancel");
    assert.equal(state.last.reason, "policy-withdrawn");
    assert.deepEqual(inputs.at(-1), { gesture: 2, phase: "cancel", reason: "policy-withdrawn" });
    assert.equal(ink.read().activeGesture, null);
    assert.equal(ink.read().lastReason, "policy-withdrawn");
    assert.equal(ops.length, paintedBeforeCancel + cancelContacts);
    const inputsAtCancel = inputs.length;
    send("pointermove", { ...at(0.5, 0.5), pointerId: 22, pressure: 0.7,
      tiltX: 0, tiltY: 0, buttons: 1 });
    send("pointerup", { ...at(0.5, 0.5), pointerId: 22, button: 0, buttons: 0,
      pressure: 0, tiltX: 0, tiltY: 0 });
    assert.equal(inputs.length, inputsAtCancel);
    assert.equal(ops.length, paintedBeforeCancel + cancelContacts);

    session.updateGate({ ...base, host, policyAllowed: true });
    send("pointerdown", { ...at(0.5, 0.5), pointerId: 23, pressure: 0.5,
      tiltX: 5, tiltY: -5, buttons: 1 });
    assert.equal(session.host.read().last?.phase, "down");
    assert.equal(ops.length, paintedBeforeCancel + cancelContacts + 1);
    send("pointerup", { ...at(0.5, 0.5), pointerId: 23, button: 0, buttons: 0,
      pressure: 0, tiltX: 5, tiltY: -5 });
    assert.equal(session.host.read().last?.phase, "up");
    assert.equal(ops.length, paintedBeforeCancel + cancelContacts + 1);
    session.dispose();
  }
});
