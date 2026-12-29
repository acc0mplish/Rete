import assert from "node:assert/strict";
import { test } from "node:test";
import { attachLocalStylus } from "../src/modules/entries/stylus.ts";
import { attachStylusInk, inkWidth, INK_COLOR } from "../src/lib/stylus-ink.ts";
import type { StylusInkHost } from "../src/lib/stylus-ink.ts";
import type { StylusHostState } from "../src/lib/stylus-receiver.ts";
import type { StylusMetadata } from "../src/lib/stylus-session.ts";
import type { StylusGate } from "../src/lib/stylus.ts";

const gate: StylusGate & { device: object | null } = {
  compiled: true, runtimeEnabled: true, surfaceApproved: true,
  pointerEventsSupported: true, deviceSupported: true, connection: {}, device: {},
  host: "windows", policyAllowed: true, entitled: true, moduleNegotiated: true,
};

type PathOp = ["moveTo" | "lineTo" | "arc", ...number[]];
type DrawOp = {
  op: "stroke" | "fill";
  composite: string;
  width: number;
  color: string;
  path: PathOp[];
};

function fakeCanvas(width = 100, height = 80) {
  const ops: DrawOp[] = [];
  let path: PathOp[] = [];
  const context = {
    lineCap: "", lineJoin: "", lineWidth: 0, strokeStyle: "", fillStyle: "",
    globalCompositeOperation: "source-over",
    beginPath() { path = []; },
    moveTo(x: number, y: number) { path.push(["moveTo", x, y]); },
    lineTo(x: number, y: number) { path.push(["lineTo", x, y]); },
    arc(x: number, y: number, r: number, start: number, end: number) {
      path.push(["arc", x, y, r, start, end]);
    },
    stroke() {
      ops.push({ op: "stroke", composite: context.globalCompositeOperation,
        width: context.lineWidth, color: context.strokeStyle, path: [...path] });
    },
    fill() {
      ops.push({ op: "fill", composite: context.globalCompositeOperation,
        width: context.lineWidth, color: context.fillStyle, path: [...path] });
    },
  };
  const canvas = { width, height, getContext: (kind: string) => kind === "2d" ? context : null };
  return { canvas: canvas as unknown as HTMLCanvasElement, ops };
}

function testSurface() {
  let now = 1;
  const bounds = { left: 20, top: 40, width: 100, height: 80 };
  class Pen extends Event {
    constructor(type: string, overrides: Record<string, unknown> = {}) {
      super(type);
      Object.assign(this, {
        pointerType: "pen", pointerId: 11, button: type === "pointerdown" ? 0 : -1,
        buttons: type === "pointerup" ? 0 : 1,
        clientX: 45, clientY: 80, pressure: 0.5, tiltX: -30, tiltY: 45,
      }, overrides);
      Object.defineProperty(this, "timeStamp", { value: now++ });
    }
  }
  const view = Object.assign(new EventTarget(), { PointerEvent: Pen, performance: { now: () => now - 1 } });
  const document = Object.assign(new EventTarget(), { defaultView: view, hidden: false });
  const surface = Object.assign(new EventTarget(), {
    ownerDocument: document, isConnected: true, getBoundingClientRect: () => bounds,
  }) as unknown as HTMLElement;
  const dispatch = (type: string, overrides: Record<string, unknown> = {}) => {
    surface.dispatchEvent(new Pen(type, overrides));
  };
  return { surface, dispatch };
}

test("receiving canvas follows pressure curve and eraser tools through local channel", () => {
  assert.equal(inkWidth(0), 1);
  assert.equal(inkWidth(0.25), 4);
  assert.equal(inkWidth(0.5), 7);
  assert.equal(inkWidth(1), 13);
  assert.equal(inkWidth(0.25, "eraser"), 8);
  assert.equal(inkWidth(-1), 1);
  assert.equal(inkWidth(2, "eraser"), 26);
  assert.equal(inkWidth(0.5, "eraser"), 14);

  const { canvas, ops } = fakeCanvas();
  const { surface, dispatch } = testSurface();
  const session = attachLocalStylus(surface, gate, canvas);
  assert.ok(session.ink);
  dispatch("pointerdown", { pressure: 0.5, tiltX: -30, tiltY: 45 });
  dispatch("pointermove", { clientX: 65, pressure: 0.5, tiltX: 12, tiltY: -8 });
  const received = session.host.read();
  assert.deepEqual(received.last?.sample, {
    x: 0.45, y: 0.5, pressure: 0.25, tiltX: 12, tiltY: -8, buttons: 1, contact: true,
  });
  assert.equal(received.cursor?.tool, "pen");
  dispatch("pointermove", { clientX: 85, pressure: 1 });
  dispatch("pointerup", { buttons: 0 });

  assert.equal(ops.length, 3);
  assert.deepEqual(ops.map((op) => [op.op, op.width, op.composite]),
    [["fill", 4, "source-over"], ["stroke", 4, "source-over"], ["stroke", 13, "source-over"]]);
  assert.ok(ops.every((op) => op.color === INK_COLOR));
  assert.equal(ops[0].path[0][0], "arc");
  assert.deepEqual(ops[1].path, [["moveTo", 25, 40], ["lineTo", 45, 40]] as PathOp[]);
  assert.deepEqual(ops[2].path, [["moveTo", 45, 40], ["lineTo", 65, 40]] as PathOp[]);

  const beforeEraser = ops.length;
  dispatch("pointerdown", { button: 5, buttons: 32, pressure: 1 });
  dispatch("pointermove", { buttons: 32, clientX: 65, pressure: 0.5 });
  assert.equal(session.host.read().cursor?.tool, "eraser");
  dispatch("pointerup", { buttons: 0 });
  const eraser = ops.slice(beforeEraser);
  assert.deepEqual(eraser.map((op) => [op.op, op.width, op.composite]),
    [["fill", 26, "destination-out"], ["stroke", 8, "destination-out"]]);
});

test("revocation and connection replacement cancel the stroke and stop painting", () => {
  const { canvas, ops } = fakeCanvas();
  const { surface, dispatch } = testSurface();
  const session = attachLocalStylus(surface, gate, canvas);
  const ink = session.ink;
  assert.ok(ink);

  dispatch("pointerdown");
  dispatch("pointermove", { clientX: 65 });
  assert.equal(ops.length, 2);
  assert.equal(ink.read().activeGesture, 1);
  session.updateGate({ ...gate, policyAllowed: false });
  assert.equal(session.reason(), "policy-withdrawn");
  assert.deepEqual([ink.read().activeGesture, ink.read().lastReason],
    [null, "policy-withdrawn"]);
  const painted = ops.length;
  dispatch("pointermove", { clientX: 85 });
  dispatch("pointerup", { buttons: 0 });
  dispatch("pointerdown", { pointerId: 22 });
  dispatch("pointermove", { pointerId: 22, clientX: 85 });
  assert.equal(ops.length, painted);
  assert.equal(ink.read().activeGesture, null);

  session.updateGate(gate);
  assert.equal(session.reason(), null);
  dispatch("pointerdown", { pointerId: 23 });
  assert.equal(ops.length, painted + 1);
  dispatch("pointerup", { pointerId: 23, buttons: 0 });
  assert.equal(ops.length, painted + 1);

  dispatch("pointerdown", { pointerId: 24 });
  dispatch("pointermove", { pointerId: 24, clientX: 65 });
  const beforeReplace = ops.length;
  session.updateGate({ ...gate, connection: {} });
  assert.equal(session.reason(), null);
  assert.deepEqual([ink.read().activeGesture, ink.read().lastReason],
    [null, "connection-changed"]);
  dispatch("pointermove", { pointerId: 24, clientX: 85 });
  dispatch("pointerup", { pointerId: 24, buttons: 0 });
  assert.equal(ops.length, beforeReplace);
  dispatch("pointerdown", { pointerId: 25 });
  assert.equal(ops.length, beforeReplace + 1);
  dispatch("pointerup", { pointerId: 25, buttons: 0 });
  session.dispose();
});

test("ink polls host snapshots idempotently and resets when receiver unbinds", () => {
  const { canvas, ops } = fakeCanvas();
  const state: StylusHostState = { revision: 0, activeGesture: null, cursor: null, last: null };
  const host: StylusInkHost = { read: () => state };
  const ink = attachStylusInk(canvas, host);
  const down: StylusMetadata = {
    host: "linux", gesture: 1, phase: "down",
    sample: { x: 0.25, y: 0.5, pressure: 0.25, tiltX: 30, tiltY: -10, buttons: 1, contact: true },
  };
  Object.assign(state, { revision: 1, activeGesture: 1, last: down });
  ink.sync();
  ink.sync();
  assert.equal(ops.length, 1);
  assert.equal(ink.read().activeGesture, 1);
  state.revision = 2;
  state.last = { ...down, phase: "move", sample: { ...down.sample, x: 0.75, pressure: 1 } };
  ink.sync();
  assert.equal(ops.length, 2);
  assert.equal(ops[1].width, 13);
  assert.deepEqual(ops[1].path, [["moveTo", 25, 40], ["lineTo", 75, 40]] as PathOp[]);

  Object.assign(state, { revision: 3, activeGesture: null, last: null });
  ink.sync();
  assert.deepEqual(ink.read(), { revision: 3, activeGesture: null, lastReason: null });
  state.revision = 4;
  state.activeGesture = 1;
  state.last = { ...down, phase: "move", sample: { ...down.sample, x: 0.75 } };
  ink.sync();
  assert.equal(ops.length, 2);
  state.revision = 5; state.activeGesture = null;
  state.last = { host: "linux", gesture: 1, phase: "cancel", reason: "policy-withdrawn" };
  ink.sync();
  assert.deepEqual(ink.read(), { revision: 5, activeGesture: null, lastReason: "policy-withdrawn" });
  assert.equal(ops.length, 2);
});
