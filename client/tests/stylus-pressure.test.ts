import assert from "node:assert/strict";
import { test } from "node:test";
import { attachLocalStylus } from "../src/modules/entries/stylus.ts";
import { inkWidth } from "../src/lib/stylus-ink.ts";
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

function testSurface() {
  let now = 0;
  class Pen extends Event {
    constructor(type: string, overrides: Record<string, unknown> = {}) {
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
  const create = (type: string, overrides: Record<string, unknown> = {}) => new Pen(type, overrides);
  const send = (type: string, overrides: Record<string, unknown> = {}) =>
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
